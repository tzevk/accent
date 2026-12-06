'use client';

import {
	useEffect,
	useRef,
	useState,
	type ChangeEvent,
	type FormEvent,
	type ReactNode,
} from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiPost, apiPut } from '@/lib/api-client';
import {
	LEAD_LIFECYCLE_ACTIONS,
	LEAD_LIFECYCLE_FIELD_BY_MESSAGE,
	LEAD_LIFECYCLE_MESSAGES,
	LEAD_LIFECYCLE_QUALIFICATION_ACTIONS,
	LEAD_LIFECYCLE_REASON_ACTIONS,
	LEAD_LIFECYCLE_TARGET_STAGE,
	canApplyLeadLifecycleAction,
	type LeadLifecycleAction,
	type LeadLifecycleField,
} from '@/lib/lead-lifecycle';
import {
	LEAD_STAGES,
	isActiveLeadStage,
	isLeadStage,
	type LeadStage,
} from '@/lib/lead-stages';
import { formatDate } from '@/lib/format';
import { leadKeys } from '@/components/leads/queries';
import type {
	LeadDetail,
	LeadLifecycleResponse,
} from '@/components/leads/types';

interface LeadLifecycleActionsProps {
	lead: Pick<
		LeadDetail,
		| 'id'
		| 'enquiry_status'
		| 'owner_user_id'
		| 'owner_name'
		| 'next_action_date'
		| 'contact_name'
		| 'contact_email'
		| 'inquiry_email'
		| 'cc_emails'
		| 'phone'
		| 'project_description'
	>;
	owners: Array<{ id: number; full_name: string }>;
	canDecide: boolean;
	canAssign: boolean;
	disabled?: boolean;
}

type FieldErrors = Partial<Record<LeadLifecycleField, string>>;

interface LeadUpdateResponse {
	success: boolean;
	data: {
		id: number;
		owner_user_id: number | null;
		owner_name: string | null;
	};
}

/**
 * The explicit lifecycle decision that moves a Lead to a stage, if one
 * exists. A plain stage change has no decision and uses the ordinary update
 * route; a qualified, nurtured, disqualified, or reopened Lead uses the
 * recorded decision route.
 */
function stageActionFor(
	targetStage: LeadStage,
	currentStage: LeadStage
): LeadLifecycleAction | null {
	if (targetStage === currentStage) return null;
	for (const action of LEAD_LIFECYCLE_ACTIONS) {
		if (LEAD_LIFECYCLE_TARGET_STAGE[action] !== targetStage) continue;
		if (canApplyLeadLifecycleAction(action, currentStage)) return action;
	}
	return null;
}

/**
 * Every destination the current stage allows. New, Attempting Contact, and
 * Connected stay ordinary stage edits; Qualified, Nurture, Disqualified, and
 * the reopening of a disqualified Lead are explicit decisions. Converted is
 * never a destination: the Proposal handoff records it.
 */
function buildStageOptions(currentStage: LeadStage): LeadStage[] {
	const options: LeadStage[] = [currentStage];
	for (const stage of LEAD_STAGES) {
		if (stage === 'Converted' || stage === currentStage) continue;
		if (stageActionFor(stage, currentStage) !== null) {
			options.push(stage);
			continue;
		}
		if (
			currentStage !== 'Disqualified' &&
			(stage === 'New' ||
				stage === 'Attempting Contact' ||
				stage === 'Connected')
		) {
			options.push(stage);
		}
	}
	return options;
}

/**
 * The field a refusal belongs to. The shared lifecycle messages already
 * carry their field; the ordinary update route names its owner and next
 * action requirements directly, so those two refusals land on their inputs.
 */
function fieldForErrorMessage(message: string): LeadLifecycleField | null {
	const known = LEAD_LIFECYCLE_FIELD_BY_MESSAGE[message];
	if (known) return known;
	if (message.includes('open legacy review item')) return 'action';
	if (message.endsWith('leads require a lead owner')) return 'owner';
	if (message.endsWith('leads require a dated next action')) {
		return 'next_action';
	}
	return null;
}

/**
 * The Lead Stage workspace: one stage selector for the Lead, whether the
 * change is an ordinary stage edit or an accountable lifecycle decision.
 *
 * The panel never writes a stage by itself. A choice stays pending until the
 * person saves it, and every refusal comes back attached to the field it
 * belongs to. A disqualification always offers its reason and its
 * cancellation warning; Converted is explained as the Proposal handoff; an
 * unresolved stage points at the Legacy review.
 */
export default function LeadLifecycleActions({
	lead,
	owners,
	canDecide,
	canAssign,
	disabled = false,
}: LeadLifecycleActionsProps) {
	const queryClient = useQueryClient();
	const [choice, setChoice] = useState<LeadStage | null>(null);
	const [reason, setReason] = useState('');
	const [scheduledFor, setScheduledFor] = useState('');
	const [nextActionText, setNextActionText] = useState('');
	const [ownerSelection, setOwnerSelection] = useState<{
		value: string;
		baseOwner: number | null;
	} | null>(null);
	const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
	const [requestError, setRequestError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const submittingRef = useRef(false);
	const focusAfterSaveRef = useRef(false);
	const selectRef = useRef<HTMLSelectElement>(null);
	const ownerRef = useRef<HTMLSelectElement>(null);
	const ownerLinkRef = useRef<HTMLAnchorElement>(null);
	const dateRef = useRef<HTMLInputElement>(null);
	const reasonRef = useRef<HTMLTextAreaElement>(null);

	const rawStage = lead.enquiry_status;
	const stage = isLeadStage(rawStage) ? rawStage : null;
	const currentStageLabel =
		typeof rawStage === 'string' && rawStage.trim() !== ''
			? rawStage.trim()
			: 'Unresolved';
	const stageValue =
		stage ?? (currentStageLabel === 'Unresolved' ? '' : currentStageLabel);
	const canChangeStage =
		canDecide && !disabled && stage !== null && stage !== 'Converted';
	const selectValue =
		canChangeStage && stage !== null ? (choice ?? stage) : stageValue;
	const stageOptions =
		canChangeStage && stage !== null ? buildStageOptions(stage) : [];

	const targetStage =
		canChangeStage && choice !== null && choice !== stage ? choice : null;
	const explicitAction =
		targetStage !== null && stage !== null
			? stageActionFor(targetStage, stage)
			: null;
	const needsReason =
		explicitAction !== null &&
		LEAD_LIFECYCLE_REASON_ACTIONS.includes(explicitAction);
	const needsActiveWork =
		targetStage !== null && isActiveLeadStage(targetStage);
	const needsNextDate = needsActiveWork && lead.next_action_date === null;
	const showsQualificationFacts =
		explicitAction !== null &&
		LEAD_LIFECYCLE_QUALIFICATION_ACTIONS.includes(explicitAction);
	const isDisqualification = explicitAction === 'Disqualify';

	const serverOwner = lead.owner_user_id;
	const ownerInDirectory =
		serverOwner !== null && owners.some((owner) => owner.id === serverOwner);
	const defaultOwnerValue = ownerInDirectory ? String(serverOwner) : '';
	const ownerUserId =
		ownerSelection && ownerSelection.baseOwner === serverOwner
			? ownerSelection.value
			: defaultOwnerValue;

	const finishSuccess = (savedStage: string): void => {
		setFieldErrors({});
		setRequestError(null);
		setChoice(null);
		setReason('');
		setScheduledFor('');
		setNextActionText('');
		setOwnerSelection(null);
		setNotice(`Lead Stage saved as ${savedStage}.`);
		focusAfterSaveRef.current = true;
		void queryClient.invalidateQueries({ queryKey: leadKeys.all });
		void queryClient.invalidateQueries({
			queryKey: leadKeys.timeline(String(lead.id)),
		});
	};

	const applyDecisionError = (error: Error): void => {
		const field = fieldForErrorMessage(error.message);
		if (field) {
			setFieldErrors({ [field]: error.message });
			setRequestError(null);
		} else {
			setFieldErrors({});
			setRequestError(error.message);
		}
	};

	const decisionMutation = useMutation<
		LeadLifecycleResponse,
		Error,
		Record<string, unknown>
	>({
		mutationFn: (body) =>
			apiPost<LeadLifecycleResponse>(`/api/leads/${lead.id}/stage`, body),
		onSuccess: (response) => finishSuccess(response.data.stage),
		onError: applyDecisionError,
		onSettled: () => {
			submittingRef.current = false;
		},
	});

	const updateMutation = useMutation<
		LeadUpdateResponse,
		Error,
		{ stage: LeadStage; body: Record<string, unknown> }
	>({
		mutationFn: ({ body }) =>
			apiPut<LeadUpdateResponse>(`/api/leads/${lead.id}`, body),
		onSuccess: (_response, variables) => finishSuccess(variables.stage),
		onError: applyDecisionError,
		onSettled: () => {
			submittingRef.current = false;
		},
	});

	const saving = decisionMutation.isPending || updateMutation.isPending;

	useEffect(() => {
		if (saving || !focusAfterSaveRef.current) return;
		focusAfterSaveRef.current = false;
		selectRef.current?.focus();
	}, [saving, choice, notice]);

	const clearFieldError = (field: LeadLifecycleField): void => {
		setFieldErrors((previous) => {
			if (!previous[field]) return previous;
			const next = { ...previous };
			delete next[field];
			return next;
		});
	};

	const handleStageChange = (event: ChangeEvent<HTMLSelectElement>): void => {
		const next = event.target.value;
		if (!isLeadStage(next)) return;
		setChoice(next === stage ? null : next);
		setFieldErrors({});
		setRequestError(null);
		setNotice(null);
	};

	const handleCancel = (): void => {
		if (saving) return;
		setChoice(null);
		setReason('');
		setScheduledFor('');
		setNextActionText('');
		setOwnerSelection(null);
		setFieldErrors({});
		setRequestError(null);
		setNotice(null);
		selectRef.current?.focus();
	};

	const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
		event.preventDefault();
		if (saving || submittingRef.current) return;
		if (targetStage === null || stage === null) return;

		const trimmedReason = reason.trim();
		const errors: FieldErrors = {};
		if (needsReason) {
			if (trimmedReason === '') {
				errors.reason = LEAD_LIFECYCLE_MESSAGES.reason_required;
			} else if (trimmedReason.length > 2000) {
				errors.reason = LEAD_LIFECYCLE_MESSAGES.reason_too_long;
			}
		}
		if (needsNextDate && scheduledFor.trim() === '') {
			errors.next_action = LEAD_LIFECYCLE_MESSAGES.next_action_invalid;
		}
		if (needsActiveWork) {
			if (!canAssign) {
				if (lead.owner_user_id === null) {
					errors.owner = LEAD_LIFECYCLE_MESSAGES.owner_required;
				}
			} else if (ownerUserId === '') {
				errors.owner = LEAD_LIFECYCLE_MESSAGES.owner_required;
			} else if (!owners.some((owner) => String(owner.id) === ownerUserId)) {
				errors.owner = LEAD_LIFECYCLE_MESSAGES.owner_unknown;
			}
		}

		setFieldErrors(errors);
		setRequestError(null);
		setNotice(null);

		if (errors.owner) {
			if (canAssign) {
				ownerRef.current?.focus();
			} else {
				ownerLinkRef.current?.focus();
			}
			return;
		}
		if (errors.next_action) {
			dateRef.current?.focus();
			return;
		}
		if (errors.reason) {
			reasonRef.current?.focus();
			return;
		}
		if (Object.keys(errors).length > 0) return;

		if (explicitAction === null) {
			// The ordinary update route must never carry these two stages:
			// Disqualified needs a reason decision, and Converted belongs to
			// the Proposal handoff.
			if (targetStage === 'Converted' || targetStage === 'Disqualified') {
				setFieldErrors({
					action: LEAD_LIFECYCLE_MESSAGES.action_not_allowed,
				});
				selectRef.current?.focus();
				return;
			}
			const body: Record<string, unknown> = {
				enquiry_status: targetStage,
			};
			if (needsNextDate) body.follow_up_date = scheduledFor;
			if (needsActiveWork && canAssign && ownerUserId !== '') {
				body.owner_user_id = Number(ownerUserId);
			}
			submittingRef.current = true;
			updateMutation.mutate({ stage: targetStage, body });
			return;
		}

		const body: Record<string, unknown> = { action: explicitAction };
		if (needsReason && trimmedReason !== '') body.reason = trimmedReason;
		if (needsActiveWork && canAssign && ownerUserId !== '') {
			body.owner_user_id = Number(ownerUserId);
		}
		if (needsNextDate) {
			const nextAction: Record<string, string> = {
				scheduled_for: scheduledFor,
			};
			const text = nextActionText.trim();
			if (text !== '') nextAction.next_action = text;
			body.next_action = nextAction;
		}
		submittingRef.current = true;
		decisionMutation.mutate(body);
	};

	const helperId = `lead-stage-help-${lead.id}`;
	const actionErrorId = `lead-stage-action-error-${lead.id}`;
	const selectId = `lead-stage-select-${lead.id}`;
	const ownerId = `lead-stage-owner-${lead.id}`;
	const ownerHelpId = `lead-stage-owner-help-${lead.id}`;
	const ownerErrorId = `lead-stage-owner-error-${lead.id}`;
	const dateId = `lead-stage-date-${lead.id}`;
	const nextActionTextId = `lead-stage-next-action-${lead.id}`;
	const nextActionErrorId = `lead-stage-next-action-error-${lead.id}`;
	const reasonId = `lead-stage-reason-${lead.id}`;
	const reasonHelpId = `lead-stage-reason-help-${lead.id}`;
	const reasonErrorId = `lead-stage-reason-error-${lead.id}`;

	let helper: ReactNode;
	if (stage === null) {
		helper = (
			<>
				This Lead has no canonical stage. Resolve it in{' '}
				<a
					href="#lead-legacy-review"
					className="font-medium text-primary underline underline-offset-4 hover:text-primary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					Legacy review
				</a>{' '}
				before changing the stage.
			</>
		);
	} else if (stage === 'Converted') {
		helper = (
			<>
				Converted is recorded by the{' '}
				<a
					href="#lead-proposal"
					className="font-medium text-primary underline underline-offset-4 hover:text-primary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					Proposal handoff
				</a>
				. The sales work continues on the linked Proposal; this Lead Stage is
				not edited here.
			</>
		);
	} else if (disabled) {
		helper =
			'Save or cancel your details changes before changing the Lead Stage.';
	} else if (!canDecide) {
		helper =
			'Your account can read the Lead Stage but not change it. Changing it needs the Lead update right.';
	} else {
		helper = 'Choose a stage and save. Nothing changes until you save it.';
	}

	const selectDescribedBy = fieldErrors.action
		? `${helperId} ${actionErrorId}`
		: helperId;
	const inputClasses =
		'w-full min-w-0 rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-60';
	const buttonPrimaryClasses =
		'w-full rounded-md bg-[#64126D] px-4 py-2 text-sm text-white hover:bg-[#52105a] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto';
	const buttonSecondaryClasses =
		'w-full rounded-md border border-border px-4 py-2 text-sm text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto';

	const stageSelect = (
		<div className="min-w-0">
			<label
				htmlFor={selectId}
				className="mb-1 block text-sm font-medium text-foreground"
			>
				Lead Stage
			</label>
			<select
				ref={selectRef}
				id={selectId}
				name="lead_stage"
				value={selectValue}
				onChange={handleStageChange}
				disabled={!canChangeStage || saving}
				aria-invalid={fieldErrors.action ? true : undefined}
				aria-describedby={selectDescribedBy}
				className={inputClasses}
			>
				{canChangeStage ? (
					stageOptions.map((option) => (
						<option key={option} value={option}>
							{option}
						</option>
					))
				) : (
					<option value={stageValue}>{currentStageLabel}</option>
				)}
			</select>
			<p
				id={helperId}
				className="mt-1 text-xs leading-relaxed text-muted-foreground"
			>
				{helper}
			</p>
			{fieldErrors.action ? (
				<p
					id={actionErrorId}
					role="alert"
					className="mt-1 text-sm text-destructive"
				>
					{fieldErrors.action}
				</p>
			) : null}
		</div>
	);

	const ownerDescribedBy = fieldErrors.owner
		? `${ownerHelpId} ${ownerErrorId}`
		: ownerHelpId;
	const reasonDescribedBy = fieldErrors.reason
		? `${reasonHelpId} ${reasonErrorId}`
		: reasonHelpId;
	const nextActionDescribedBy = fieldErrors.next_action
		? nextActionErrorId
		: undefined;

	return (
		<section
			aria-labelledby={`lead-stage-heading-${lead.id}`}
			className="min-w-0 rounded-lg border border-border bg-card p-6"
		>
			<h3
				id={`lead-stage-heading-${lead.id}`}
				className="text-lg font-medium text-foreground"
			>
				Lead Stage
			</h3>
			<p className="mt-1 break-words text-sm text-muted-foreground">
				Current stage:{' '}
				<span className="font-medium text-foreground">{currentStageLabel}</span>
			</p>

			{canChangeStage || disabled ? (
				<form
					name="lead-stage"
					noValidate
					onSubmit={handleSubmit}
					aria-busy={saving}
					className="mt-4 space-y-4"
				>
					{stageSelect}

					{targetStage !== null ? (
						<>
							{showsQualificationFacts ? (
								<fieldset className="min-w-0 rounded-md border border-border p-3">
									<legend className="px-1 text-sm font-medium text-foreground">
										Qualification facts
									</legend>
									<dl className="space-y-2">
										<div className="min-w-0">
											<dt className="text-xs font-medium text-muted-foreground">
												Named contact
											</dt>
											<dd className="break-words text-sm text-foreground">
												{lead.contact_name ?? 'Missing'}
											</dd>
											{fieldErrors.contact_name ? (
												<p
													role="alert"
													className="mt-1 text-sm text-destructive"
												>
													{fieldErrors.contact_name}
												</p>
											) : null}
										</div>
										<div className="min-w-0">
											<dt className="text-xs font-medium text-muted-foreground">
												Phone or email
											</dt>
											<dd className="break-words text-sm text-foreground">
												{lead.phone ??
													lead.contact_email ??
													lead.inquiry_email ??
													lead.cc_emails ??
													'Missing'}
											</dd>
											{fieldErrors.contact_details ? (
												<p
													role="alert"
													className="mt-1 text-sm text-destructive"
												>
													{fieldErrors.contact_details}
												</p>
											) : null}
										</div>
										<div className="min-w-0">
											<dt className="text-xs font-medium text-muted-foreground">
												Project need
											</dt>
											<dd className="break-words text-sm text-foreground">
												{lead.project_description ?? 'Missing'}
											</dd>
											{fieldErrors.project_need ? (
												<p
													role="alert"
													className="mt-1 text-sm text-destructive"
												>
													{fieldErrors.project_need}
												</p>
											) : null}
										</div>
									</dl>
									<p className="mt-2 text-xs text-muted-foreground">
										Budget and project timing are not Lead fields, so they never
										block a qualification.
									</p>
								</fieldset>
							) : null}

							{needsActiveWork ? (
								<>
									{canAssign ? (
										<div className="min-w-0">
											<label
												htmlFor={ownerId}
												className="mb-1 block text-sm font-medium text-foreground"
											>
												Lead owner
											</label>
											<select
												ref={ownerRef}
												id={ownerId}
												name="owner_user_id"
												value={ownerUserId}
												onChange={(event) => {
													setOwnerSelection({
														value: event.target.value,
														baseOwner: lead.owner_user_id,
													});
													clearFieldError('owner');
												}}
												disabled={saving}
												required
												aria-invalid={fieldErrors.owner ? true : undefined}
												aria-describedby={ownerDescribedBy}
												className={inputClasses}
											>
												<option value="">Choose an owner</option>
												{owners.map((owner) => (
													<option key={owner.id} value={String(owner.id)}>
														{owner.full_name}
													</option>
												))}
											</select>
											<p
												id={ownerHelpId}
												className="mt-1 text-xs leading-relaxed text-muted-foreground"
											>
												{owners.length === 0
													? 'No active owners are available. Assign an active owner before saving this stage.'
													: lead.owner_user_id !== null && !ownerInDirectory
														? 'The current owner is not an active user. Choose an active owner.'
														: 'Choose the active owner accountable for this stage.'}
											</p>
											{fieldErrors.owner ? (
												<p
													id={ownerErrorId}
													role="alert"
													className="mt-1 text-sm text-destructive"
												>
													{fieldErrors.owner}
												</p>
											) : null}
										</div>
									) : (
										<div className="min-w-0 rounded-md border border-border p-3">
											<p className="text-sm font-medium text-foreground">
												Lead owner
											</p>
											<p className="break-words text-sm text-foreground">
												{lead.owner_name ??
													(lead.owner_user_id === null
														? 'Unassigned intake'
														: `Owner #${lead.owner_user_id}`)}
											</p>
											{lead.owner_user_id === null ? (
												<p
													id={ownerErrorId}
													role="alert"
													className="mt-1 text-sm text-destructive"
												>
													This stage needs an active Lead owner.{' '}
													<a
														ref={ownerLinkRef}
														href="#lead-owner"
														className="font-medium underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
													>
														Assign a Lead Owner
													</a>{' '}
													before saving. Nothing is sent until you do.
												</p>
											) : (
												<p className="mt-1 text-xs leading-relaxed text-muted-foreground">
													This stage keeps the current owner. The assign right
													is not needed to save it.
												</p>
											)}
											{lead.owner_user_id !== null && fieldErrors.owner ? (
												<p
													role="alert"
													className="mt-1 text-sm text-destructive"
												>
													{fieldErrors.owner}
												</p>
											) : null}
										</div>
									)}

									{needsNextDate ? (
										<div
											className={`grid grid-cols-1 gap-4${
												explicitAction !== null ? ' sm:grid-cols-2' : ''
											}`}
										>
											<div className="min-w-0">
												<label
													htmlFor={dateId}
													className="mb-1 block text-sm font-medium text-foreground"
												>
													Next action date
												</label>
												<input
													ref={dateRef}
													id={dateId}
													name="next_action_date"
													type="date"
													value={scheduledFor}
													onChange={(event) => {
														setScheduledFor(event.target.value);
														clearFieldError('next_action');
													}}
													disabled={saving}
													required
													aria-invalid={
														fieldErrors.next_action ? true : undefined
													}
													aria-describedby={nextActionDescribedBy}
													className={inputClasses}
												/>
											</div>
											{explicitAction !== null ? (
												<div className="min-w-0">
													<label
														htmlFor={nextActionTextId}
														className="mb-1 block text-sm font-medium text-foreground"
													>
														Next action description
													</label>
													<input
														id={nextActionTextId}
														name="next_action"
														type="text"
														value={nextActionText}
														onChange={(event) =>
															setNextActionText(event.target.value)
														}
														disabled={saving}
														className={inputClasses}
													/>
												</div>
											) : null}
										</div>
									) : (
										<p className="break-words text-sm text-foreground">
											Next action:{' '}
											<span className="font-medium">
												{formatDate(lead.next_action_date)}
											</span>{' '}
											<span className="text-muted-foreground">
												(kept as it is)
											</span>
										</p>
									)}
									{fieldErrors.next_action ? (
										<p
											id={nextActionErrorId}
											role="alert"
											className="text-sm text-destructive"
										>
											{fieldErrors.next_action}
										</p>
									) : null}
								</>
							) : null}

							{isDisqualification ? (
								<p className="rounded-md border border-amber-300/70 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100">
									Outstanding Lead Next Actions will be cancelled.
								</p>
							) : null}

							{explicitAction === 'Reopen' ? (
								<p className="text-sm leading-relaxed text-muted-foreground">
									Attempting Contact here records a Reopen decision: the Lead
									leaves Disqualified with a reason, returns to active outreach,
									and keeps the earlier disqualification in its history.
								</p>
							) : null}

							{needsReason ? (
								<div className="min-w-0">
									<label
										htmlFor={reasonId}
										className="mb-1 block text-sm font-medium text-foreground"
									>
										Reason
									</label>
									<textarea
										ref={reasonRef}
										id={reasonId}
										name="reason"
										rows={3}
										value={reason}
										onChange={(event) => {
											setReason(event.target.value);
											clearFieldError('reason');
										}}
										disabled={saving}
										required
										maxLength={2000}
										aria-invalid={fieldErrors.reason ? true : undefined}
										aria-describedby={reasonDescribedBy}
										className={inputClasses}
									/>
									<p
										id={reasonHelpId}
										className="mt-1 text-xs text-muted-foreground"
									>
										Up to 2,000 characters.
									</p>
									{fieldErrors.reason ? (
										<p
											id={reasonErrorId}
											role="alert"
											className="mt-1 text-sm text-destructive"
										>
											{fieldErrors.reason}
										</p>
									) : null}
								</div>
							) : null}

							<div className="flex flex-col gap-3 sm:flex-row sm:items-center">
								<button
									type="submit"
									disabled={saving}
									className={buttonPrimaryClasses}
								>
									{saving ? 'Saving…' : 'Save Lead Stage'}
								</button>
								<button
									type="button"
									onClick={handleCancel}
									disabled={saving}
									className={buttonSecondaryClasses}
								>
									Cancel
								</button>
							</div>
						</>
					) : null}

					{!canChangeStage ? (
						<div className="flex flex-col gap-3 sm:flex-row sm:items-center">
							<button type="submit" disabled className={buttonPrimaryClasses}>
								Save Lead Stage
							</button>
						</div>
					) : null}
				</form>
			) : (
				<div className="mt-4">{stageSelect}</div>
			)}

			<div aria-live="polite" className="mt-3 space-y-2">
				{requestError ? (
					<p role="alert" className="break-words text-sm text-destructive">
						{requestError}
					</p>
				) : null}
				{notice ? (
					<p
						role="status"
						className="break-words text-sm text-emerald-700 dark:text-emerald-400"
					>
						{notice}
					</p>
				) : null}
			</div>
		</section>
	);
}
