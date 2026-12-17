'use client';

import type { ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import { cn } from '@/lib/cn';
import { formatCurrency } from '@/lib/format';
import type {
	SalaryTimelineAgreementDto,
	SalaryTimelineDto,
} from '@/lib/salary-profile-commands';
import {
	PAY_TERM_FIELD_LABELS,
	agreementKey,
	blockerExplanations,
	displayDate,
	displayMonth,
	formatPeriod,
	payBasisLabel,
	revisionStartFor,
	payTermMissingActions,
	salaryTypeLabel,
} from '@/components/salary-profiles/salary-profile-form';

const GROUPS = [
	{ key: 'current', heading: 'Current' },
	{ key: 'scheduled', heading: 'Scheduled' },
	{ key: 'previous', heading: 'Previous' },
	{ key: 'cancelled', heading: 'Cancelled' },
] as const;

const ACTION_BUTTON_CLASS =
	'min-h-10 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50';

function Badge({
	children,
	tone = 'bg-muted text-muted-foreground',
}: {
	children: ReactNode;
	tone?: string;
}) {
	return (
		<span
			className={cn(
				'inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium',
				tone
			)}
		>
			{children}
		</span>
	);
}

function CtcValue({ agreement }: { agreement: SalaryTimelineAgreementDto }) {
	const { ctc } = agreement;
	if (ctc.status !== 'resolved' || ctc.amount === null) {
		return (
			<span
				className={cn(
					'text-sm',
					ctc.status === 'invalid'
						? 'font-medium text-destructive'
						: 'text-muted-foreground'
				)}
			>
				{ctc.status === 'invalid' ? 'Invalid CTC' : 'CTC not recorded'}
			</span>
		);
	}

	const legacySource =
		ctc.source === 'gross' ? 'legacy gross' : 'legacy gross salary';

	return (
		<span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
			<span className="text-base font-semibold tabular-nums text-foreground">
				{formatCurrency(ctc.amount)}
			</span>
			<span className="text-xs text-muted-foreground">monthly CTC</span>
			{ctc.legacy_fallback && (
				<Badge tone="bg-amber-50 text-amber-900">From {legacySource}</Badge>
			)}
		</span>
	);
}

function PayTermsValue({
	agreement,
}: {
	agreement: SalaryTimelineAgreementDto;
}) {
	const terms = agreement.pay_terms;
	if (terms === undefined) return null;
	if (terms.complete) {
		const basisAmount =
			terms.pay_basis === 'monthly' && terms.monthly_earnings !== null
				? `${formatCurrency(terms.monthly_earnings)} monthly earnings`
				: terms.pay_basis === 'hourly' && terms.hourly_wage !== null
					? `${formatCurrency(terms.hourly_wage)} hourly wage`
					: payBasisLabel(terms.pay_basis);
		return <p className="text-sm text-muted-foreground">{basisAmount}</p>;
	}
	const cancelled = agreement.classification === 'cancelled';
	if (cancelled) return null;
	const nextStep = agreement.actions.includes('correct')
		? 'Correct this agreement to add it.'
		: 'Add it in a new Salary Revision.';
	const missingActions = payTermMissingActions(agreement).filter(
		({ field }) =>
			!(agreement.classification === 'current' && field === 'pay_basis')
	);
	if (missingActions.length === 0 && terms.conflicting_fields.length === 0) {
		return null;
	}
	return (
		<div className="space-y-0.5">
			{missingActions.map(({ field, label, action }) => (
				<p key={field} className="text-xs font-medium text-amber-900">
					Missing: {label} — {action} {nextStep}
				</p>
			))}
			{terms.conflicting_fields.length > 0 && (
				<p className="text-xs font-medium text-amber-900">
					Conflicting:{' '}
					{terms.conflicting_fields
						.map((field) => PAY_TERM_FIELD_LABELS[field])
						.join(', ')}{' '}
					— correct the agreement terms. {nextStep}
				</p>
			)}
		</div>
	);
}

function PayBasisBlockedCallout({
	agreement,
	busy,
	canCorrect,
	canRevise,
	revisionStart,
	onCorrect,
	onRevise,
}: {
	agreement: SalaryTimelineAgreementDto;
	busy: boolean;
	canCorrect: boolean;
	canRevise: boolean;
	revisionStart: string | null;
	onCorrect: (agreement: SalaryTimelineAgreementDto) => void;
	onRevise: (agreement: SalaryTimelineAgreementDto) => void;
}) {
	const needsRevision = !canCorrect && canRevise;
	const addPayTerms = () => {
		if (canCorrect) {
			onCorrect(agreement);
		} else if (canRevise) {
			onRevise(agreement);
		} else {
			return;
		}
		window.requestAnimationFrame(() => {
			document.getElementById('salary-pay-basis')?.focus();
		});
	};

	return (
		<div className="mb-3 flex flex-wrap items-center gap-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-3 dark:border-amber-700 dark:bg-amber-950">
			<AlertTriangle
				aria-hidden="true"
				className="h-5 w-5 shrink-0 text-amber-700 dark:text-amber-300"
			/>
			<div className="min-w-0 flex-1">
				<p className="text-base font-bold text-amber-950 dark:text-amber-100">
					Payroll blocked — Pay Basis missing
				</p>
				{needsRevision ? (
					<p className="text-sm text-amber-900 dark:text-amber-200">
						This agreement is already used by payroll and cannot be edited. Add
						Monthly earnings or Hourly wage in a new Salary Revision
						{revisionStart ? ` starting ${displayMonth(revisionStart)}` : ''}.
					</p>
				) : (
					<p className="text-sm text-amber-900 dark:text-amber-200">
						Choose Monthly earnings or Hourly wage.
					</p>
				)}
			</div>
			{(canCorrect || canRevise) && (
				<button
					type="button"
					disabled={busy}
					onClick={addPayTerms}
					className={cn(
						ACTION_BUTTON_CLASS,
						'bg-primary px-4 text-sm text-primary-foreground hover:bg-primary/90'
					)}
				>
					{needsRevision ? 'Add pay terms in new Revision' : 'Add pay terms'}
				</button>
			)}
		</div>
	);
}

export interface SalaryProfileHistoryProps {
	timeline: SalaryTimelineDto;
	selectedKey: string | null;
	busy: boolean;
	onView: (agreement: SalaryTimelineAgreementDto) => void;
	onCorrect: (agreement: SalaryTimelineAgreementDto) => void;
	onRevise: (agreement: SalaryTimelineAgreementDto) => void;
	onCancel: (agreement: SalaryTimelineAgreementDto) => void;
}

/**
 * Current / Scheduled / Previous / Cancelled agreement history. Action
 * availability comes from the server's already-filtered `actions`, and the
 * component additionally refuses to render a write control the session
 * cannot use.
 *
 * The rows are flat divisions of one history, not nested cards, so long
 * periods, captions and button groups wrap cleanly on narrow screens while
 * every action and the CTC provenance stay visible.
 */
export function SalaryProfileHistory({
	timeline,
	selectedKey,
	busy,
	onView,
	onCorrect,
	onRevise,
	onCancel,
}: SalaryProfileHistoryProps) {
	const canUpdate = timeline.permissions.can_update;
	const canDelete = timeline.permissions.can_delete;

	return (
		<section aria-labelledby="salary-history-heading" className="min-w-0">
			<h2
				id="salary-history-heading"
				className="mb-3 text-lg font-semibold text-foreground"
			>
				Salary history
			</h2>

			{timeline.agreements.length === 0 ? (
				<p className="text-sm text-muted-foreground">
					No agreements recorded for this Employee.
				</p>
			) : (
				<div className="space-y-6">
					{GROUPS.map((group) => {
						const items = timeline.agreements.filter(
							(agreement) => agreement.classification === group.key
						);
						if (items.length === 0) return null;
						const current = group.key === 'current';
						return (
							<div key={group.key} className="min-w-0">
								<h3
									className={cn(
										'mb-2 font-semibold',
										current
											? 'text-sm text-foreground'
											: 'text-xs text-muted-foreground'
									)}
								>
									{group.heading}
								</h3>
								<ul
									className={cn(
										'divide-y divide-border',
										current
											? 'rounded-lg border border-border bg-primary/5'
											: 'border-t border-border'
									)}
								>
									{items.map((agreement) => {
										const selected = selectedKey === agreementKey(agreement);
										const cancelled = agreement.classification === 'cancelled';
										const blockers = cancelled
											? []
											: blockerExplanations(agreement.action_blockers);
										const canCorrect =
											canUpdate && agreement.actions.includes('correct');
										const canRevise =
											canUpdate && agreement.actions.includes('revise');
										const canCancel =
											canDelete && agreement.actions.includes('cancel');
										const payTerms = agreement.pay_terms;
										const missingPayBasis =
											current &&
											payTerms !== undefined &&
											!payTerms.complete &&
											payTerms.missing_fields.includes('pay_basis');
										return (
											<li
												key={agreementKey(agreement)}
												className={cn(
													'min-w-0 py-4',
													current && 'px-3 sm:px-4'
												)}
											>
												{missingPayBasis && (
													<PayBasisBlockedCallout
														agreement={agreement}
														busy={busy}
														canCorrect={canCorrect}
														canRevise={canRevise}
														revisionStart={
															!canCorrect && canRevise
																? revisionStartFor(
																		agreement,
																		timeline.server_date
																	)
																: null
														}
														onCorrect={onCorrect}
														onRevise={onRevise}
													/>
												)}
												<div className="flex min-w-0 flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
													<div className="min-w-0 space-y-1.5">
														<div className="flex flex-wrap items-center gap-2">
															<h4 className="min-w-0 break-words text-sm font-semibold text-foreground">
																{salaryTypeLabel(agreement.salary_type)}{' '}
																agreement
															</h4>
															<Badge
																tone={
																	agreement.pay_stream === 'contract'
																		? 'bg-indigo-100 text-indigo-900'
																		: 'bg-secondary text-secondary-foreground'
																}
															>
																{agreement.pay_stream === 'contract'
																	? 'Contract'
																	: 'Payroll'}
															</Badge>
															<Badge
																tone={
																	agreement.agreement_source ===
																	'salary_structures'
																		? 'bg-amber-100 text-amber-900'
																		: 'bg-muted text-muted-foreground'
																}
															>
																{agreement.agreement_source ===
																'salary_structures'
																	? 'Legacy structure'
																	: `Agreement #${agreement.agreement_id}`}
															</Badge>
															{agreement.used && (
																<Badge tone="bg-emerald-100 text-emerald-900">
																	Used by payroll
																</Badge>
															)}
															{agreement.read_only && !cancelled && (
																<Badge tone="bg-muted text-muted-foreground">
																	Read-only
																</Badge>
															)}
															{selected && (
																<Badge tone="bg-primary text-primary-foreground">
																	Viewing
																</Badge>
															)}
														</div>

														<CtcValue agreement={agreement} />
														<PayTermsValue agreement={agreement} />
														<p className="text-sm text-muted-foreground">
															{cancelled && !agreement.effective_to
																? `Planned start: ${displayDate(agreement.effective_from)}`
																: `${cancelled ? 'Planned dates: ' : ''}${formatPeriod(
																		agreement.effective_from,
																		agreement.effective_to
																	)}`}
														</p>
														{agreement.use_months.length > 0 && (
															<p className="break-words text-xs text-muted-foreground">
																Used months:{' '}
																{agreement.use_months
																	.map((month) => displayDate(month))
																	.join(', ')}
															</p>
														)}

														{blockers.map((explanation) => (
															<p
																key={explanation}
																className="text-xs text-amber-900"
															>
																{explanation}
															</p>
														))}

														{agreement.cancelled_reason && (
															<p className="break-words text-xs text-muted-foreground">
																Cancellation reason:{' '}
																<span>{agreement.cancelled_reason}</span>
															</p>
														)}
													</div>

													<div className="flex min-w-0 flex-wrap items-start gap-2 lg:justify-end">
														<button
															type="button"
															onClick={() => onView(agreement)}
															className={cn(
																ACTION_BUTTON_CLASS,
																'border border-border bg-background text-foreground hover:bg-muted'
															)}
														>
															View terms
														</button>
														{canCorrect && (
															<button
																type="button"
																disabled={busy}
																onClick={() => onCorrect(agreement)}
																className={cn(
																	ACTION_BUTTON_CLASS,
																	'border border-primary bg-background text-accent-foreground hover:bg-accent'
																)}
															>
																Edit agreement
															</button>
														)}
														{canRevise && (
															<button
																type="button"
																disabled={busy}
																onClick={() => onRevise(agreement)}
																className={cn(
																	ACTION_BUTTON_CLASS,
																	'bg-primary text-primary-foreground hover:bg-primary/90'
																)}
															>
																New Salary Revision
															</button>
														)}
														{canCancel && (
															<button
																type="button"
																disabled={busy}
																onClick={() => onCancel(agreement)}
																className={cn(
																	ACTION_BUTTON_CLASS,
																	'border border-destructive/30 bg-destructive/5 text-destructive hover:bg-destructive/10'
																)}
															>
																Cancel scheduled agreement
															</button>
														)}
													</div>
												</div>
											</li>
										);
									})}
								</ul>
							</div>
						);
					})}
				</div>
			)}
		</section>
	);
}
