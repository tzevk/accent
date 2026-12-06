'use client';

import Navbar from '@/components/Navbar';
import { use, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useSessionRBAC } from '@/utils/client-rbac';
import {
	RESOURCES as RBAC_RESOURCES,
	PERMISSIONS as RBAC_PERMISSIONS,
} from '@/utils/rbac';
import { apiDelete } from '@/lib/api-client';
import { formatDate, formatDateTime } from '@/lib/format';
import { cn } from '@/lib/cn';
import LegacyReviewPanel from '@/components/leads/LegacyReviewPanel';
import DuplicateReview from '@/components/leads/DuplicateReview';
import OwnershipHistory from '@/components/leads/OwnershipHistory';
import LeadAssignForm from '@/components/leads/LeadAssignForm';
import LeadActivityForm from '@/components/leads/LeadActivityForm';
import LeadLifecycleActions from '@/components/leads/LeadLifecycleActions';
import LeadConversionAction from '@/components/leads/LeadConversionAction';
import LeadProposalProgressPanel from '@/components/leads/LeadProposalProgress';
import LeadDetailsEditor from '@/components/leads/LeadDetailsEditor';
import LeadTimeline from '@/components/leads/LeadTimeline';
import {
	leadKeys,
	useLeadDetail,
	useLeadOwners,
} from '@/components/leads/queries';
import {
	ArrowLeftIcon,
	PencilIcon,
	TrashIcon,
	PhoneIcon,
	EnvelopeIcon,
	MapPinIcon,
	CalendarIcon,
	FlagIcon,
	UserIcon,
	BuildingOfficeIcon,
	DocumentTextIcon,
} from '@heroicons/react/24/outline';

interface LeadDetailsProps {
	params: Promise<{ id: string }>;
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const CARD = 'bg-card text-card-foreground rounded-lg border border-border p-6';
const FIELD_LABEL = 'text-sm font-medium text-foreground mb-1';
const FIELD_VALUE = 'text-sm text-foreground';

const PRIORITY_TONES: Record<string, string> = {
	high: 'text-red-600',
	medium: 'text-yellow-600',
	low: 'text-green-600',
};

/** The canonical details editor is opt-in through the canonical URL. */
function requestsDetailsEdit(value: string | string[] | undefined): boolean {
	if (Array.isArray(value)) return value.includes('details');
	return value === 'details';
}

/**
 * Lead detail workspace. This is the canonical Lead screen: details are
 * edited inline here, and the Lead Stage control and the Lead Owner panel
 * remain the one authority for their decisions.
 */
export default function LeadDetails({
	params,
	searchParams,
}: LeadDetailsProps) {
	const { id } = use(params);
	const query = use(searchParams);
	const router = useRouter();
	const queryClient = useQueryClient();
	const editDetailsButtonRef = useRef<HTMLButtonElement>(null);
	const wasEditingDetails = useRef(false);
	const [detailsNotice, setDetailsNotice] = useState<{
		leadId: string;
		message: string;
	} | null>(null);
	const { loading: rbacLoading, can } = useSessionRBAC();
	const canView =
		!rbacLoading && can(RBAC_RESOURCES.LEADS, RBAC_PERMISSIONS.READ);
	const canEdit =
		!rbacLoading && can(RBAC_RESOURCES.LEADS, RBAC_PERMISSIONS.UPDATE);
	const canDelete =
		!rbacLoading && can(RBAC_RESOURCES.LEADS, RBAC_PERMISSIONS.DELETE);
	const canAssign =
		!rbacLoading && can(RBAC_RESOURCES.LEADS, RBAC_PERMISSIONS.ASSIGN);
	// The canonical Proposal decision needs the Lead update right and the
	// right to read the Proposals the decision is made between.
	const canReviewProposal =
		canEdit && can(RBAC_RESOURCES.PROPOSALS, RBAC_PERMISSIONS.READ);
	// The handoff needs the Lead convert right, the Lead update right, and
	// the right to create Proposals. The server checks the same three.
	const canConvert =
		canEdit &&
		can(RBAC_RESOURCES.LEADS, RBAC_PERMISSIONS.CONVERT) &&
		can(RBAC_RESOURCES.PROPOSALS, RBAC_PERMISSIONS.CREATE);
	const detailQuery = useLeadDetail(id, canView);
	const ownersQuery = useLeadOwners(!rbacLoading && canAssign);
	const deleteMutation = useMutation<{ success: boolean }, Error, void>({
		mutationFn: () => apiDelete(`/api/leads/${id}`),
		onSuccess: () => {
			alert('Lead deleted successfully!');
			void queryClient.invalidateQueries({ queryKey: leadKeys.all });
			router.push('/leads');
		},
		onError: (error) => {
			alert('Error deleting lead: ' + error.message);
		},
	});

	const lead = detailQuery.data?.data ?? null;
	const loading = detailQuery.isPending;
	const loadError =
		detailQuery.error instanceof Error ? detailQuery.error.message : null;
	const ownerNames: Record<number, string> = {};
	for (const row of ownersQuery.data?.data ?? []) {
		ownerNames[row.id] = row.full_name;
	}

	const queryWantsDetails = requestsDetailsEdit(query.edit) && canEdit;
	const [editingDetails, setEditingDetails] = useState(queryWantsDetails);
	const lastQueryWantsDetails = useRef(queryWantsDetails);

	// A direct link or a same-route query navigation opens or closes the
	// editor, while the local state makes Save and Cancel immediate.
	useEffect(() => {
		if (queryWantsDetails === lastQueryWantsDetails.current) return;
		lastQueryWantsDetails.current = queryWantsDetails;
		setEditingDetails(queryWantsDetails);
	}, [queryWantsDetails]);

	// Save and Cancel restore focus to the button that opened the editor.
	useEffect(() => {
		if (wasEditingDetails.current && !editingDetails) {
			editDetailsButtonRef.current?.focus();
		}
		wasEditingDetails.current = editingDetails;
	}, [editingDetails]);

	const openDetailsEditor = (): void => {
		setDetailsNotice(null);
		setEditingDetails(true);
		router.replace(`/leads/${lead?.id ?? id}?edit=details`, {
			scroll: false,
		});
	};

	const closeDetailsEditor = (notice: string | null): void => {
		setDetailsNotice(
			notice ? { leadId: String(lead?.id ?? id), message: notice } : null
		);
		setEditingDetails(false);
		router.replace(`/leads/${lead?.id ?? id}`, { scroll: false });
	};

	const handleDelete = (): void => {
		if (!lead) return;
		if (
			window.confirm(
				`Are you sure you want to delete this lead from "${lead.company_name ?? 'this company'}"? This will mark it as deleted.`
			)
		) {
			deleteMutation.mutate();
		}
	};

	if (loading) {
		return (
			<div className="h-[calc(100vh-4rem)] bg-background flex flex-col overflow-hidden">
				<Navbar />
				<div className="flex-1 flex items-center justify-center">
					<div className="text-center" role="status">
						<div className="animate-spin rounded-full h-12 w-12 border-b-2 border-accent-primary mx-auto"></div>
						<p className="mt-4 text-muted-foreground">
							Loading lead details...
						</p>
					</div>
				</div>
			</div>
		);
	}

	if (!lead || loadError) {
		return (
			<div className="h-[calc(100vh-4rem)] bg-background flex flex-col overflow-hidden">
				<Navbar />
				<div className="flex-1 flex items-center justify-center">
					<div className="text-center">
						<h1 className="text-xl font-semibold text-foreground">
							{loadError
								? 'Lead details could not be loaded'
								: 'Lead not found'}
						</h1>
						<p className="mt-2 text-muted-foreground" role="alert">
							{loadError ?? "The lead you're looking for doesn't exist."}
						</p>
						<button
							type="button"
							onClick={() => router.push('/leads')}
							className="mt-4 bg-[#64126D] text-white px-4 py-2 rounded-md hover:bg-[#52105a]"
						>
							Back to Leads
						</button>
					</div>
				</div>
			</div>
		);
	}

	return (
		<div className="h-[calc(100vh-4rem)] bg-background flex flex-col overflow-hidden">
			<Navbar />
			<div className="flex-1 overflow-hidden">
				{/* The container is a column: the header keeps its own height
				    and the scroll area takes the rest. A scroll area sized
				    with h-full instead would ignore the header and reach
				    past the bottom of the page, where its last rows can
				    never be seen. */}
				<div className="h-full px-6 lg:px-8 xl:px-12 2xl:px-16 pt-6 max-w-[1800px] mx-auto w-full flex flex-col">
					{/* The header wraps: on a phone the actions move under the
					    title instead of running past the edge of the page. */}
					<div className="mb-6 flex shrink-0 flex-wrap items-start justify-between gap-3">
						<div className="flex min-w-0 items-center space-x-4">
							<button
								type="button"
								onClick={() => router.back()}
								aria-label="Go back to leads"
								className="p-2 hover:bg-muted rounded-full transition-colors"
							>
								<ArrowLeftIcon className="h-5 w-5 text-muted-foreground" />
							</button>
							<div className="min-w-0">
								<h1 className="text-2xl font-bold text-foreground break-words">
									{lead.company_name ?? 'Lead'}
								</h1>
								<p className="text-muted-foreground">Lead Details</p>
							</div>
						</div>
						<div className="flex shrink-0 flex-wrap gap-3">
							{canEdit && !editingDetails ? (
								<button
									ref={editDetailsButtonRef}
									type="button"
									onClick={openDetailsEditor}
									className="bg-[#64126D] text-white px-4 py-2 rounded-md hover:bg-[#52105a] flex items-center space-x-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
								>
									<PencilIcon className="h-4 w-4" aria-hidden="true" />
									<span>Edit details</span>
								</button>
							) : null}
							{canDelete ? (
								<button
									type="button"
									onClick={handleDelete}
									disabled={deleteMutation.isPending}
									className="bg-red-600 text-white px-4 py-2 rounded-md hover:bg-red-700 disabled:opacity-50 flex items-center space-x-2"
								>
									<TrashIcon className="h-4 w-4" aria-hidden="true" />
									<span>Delete</span>
								</button>
							) : null}
						</div>
					</div>

					<div className="flex-1 min-h-0 overflow-y-auto pb-8">
						<div className="space-y-6 max-w-7xl">
							{detailsNotice?.leadId === String(lead.id) ? (
								<p
									role="status"
									className="rounded-md border border-primary/30 bg-primary/10 px-4 py-3 text-sm text-foreground"
								>
									{detailsNotice.message}
								</p>
							) : null}

							{/* One Lead Stage control, high in the workspace. The
							    details editor asks the operator to save or cancel
							    before changing the stage. */}
							<div id="lead-stage" className="scroll-mt-6">
								<LeadLifecycleActions
									lead={lead}
									owners={ownersQuery.data?.data ?? []}
									canDecide={canEdit}
									canAssign={canAssign}
									disabled={editingDetails}
								/>
							</div>

							<div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
								<div className="xl:col-span-2 space-y-6 min-w-0">
									{editingDetails ? (
										<LeadDetailsEditor
											key={String(lead.id)}
											lead={lead}
											canEdit={canEdit}
											onCancel={() => closeDetailsEditor(null)}
											onSaved={() => closeDetailsEditor('Lead details saved.')}
										/>
									) : null}

									<div id="lead-legacy-review" className="scroll-mt-6">
										<LegacyReviewPanel
											lead={lead}
											owners={ownersQuery.data?.data ?? []}
											canReviewStage={canEdit}
											canReviewOwner={canAssign}
											canReviewProposal={canReviewProposal}
										/>
									</div>

									{!editingDetails ? (
										<>
											<section
												aria-labelledby="lead-company-heading"
												className={CARD}
											>
												<h2
													id="lead-company-heading"
													className="text-lg font-medium text-foreground mb-4 flex items-center"
												>
													<BuildingOfficeIcon
														className="h-5 w-5 mr-2 text-muted-foreground"
														aria-hidden="true"
													/>
													Company &amp; Contact Information
												</h2>
												<div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4">
													<div>
														<p className={FIELD_LABEL}>Company Name</p>
														<p className={FIELD_VALUE}>
															{lead.company_name || 'N/A'}
														</p>
													</div>
													<div>
														<p className={FIELD_LABEL}>Contact Person</p>
														<p className={cn(FIELD_VALUE, 'flex items-center')}>
															<UserIcon
																className="h-4 w-4 mr-1 text-muted-foreground"
																aria-hidden="true"
															/>
															{lead.contact_name || 'N/A'}
														</p>
													</div>
													<div>
														<p className={FIELD_LABEL}>Designation</p>
														<p className={FIELD_VALUE}>
															{lead.designation || 'N/A'}
														</p>
													</div>
													<div>
														<p className={FIELD_LABEL}>Contact Email</p>
														<p className={cn(FIELD_VALUE, 'flex items-center')}>
															<EnvelopeIcon
																className="h-4 w-4 mr-1 text-muted-foreground"
																aria-hidden="true"
															/>
															<span className="break-all">
																{lead.contact_email || 'N/A'}
															</span>
														</p>
													</div>
													<div>
														<p className={FIELD_LABEL}>Phone</p>
														<p className={cn(FIELD_VALUE, 'flex items-center')}>
															<PhoneIcon
																className="h-4 w-4 mr-1 text-muted-foreground"
																aria-hidden="true"
															/>
															{lead.phone || 'N/A'}
														</p>
													</div>
													<div>
														<p className={FIELD_LABEL}>Location</p>
														<p className={cn(FIELD_VALUE, 'flex items-center')}>
															<MapPinIcon
																className="h-4 w-4 mr-1 text-muted-foreground"
																aria-hidden="true"
															/>
															{lead.city || 'N/A'}
														</p>
													</div>
													<div className="lg:col-span-2 xl:col-span-3">
														<p className={FIELD_LABEL}>Inquiry Email</p>
														<p className={cn(FIELD_VALUE, 'flex items-center')}>
															<EnvelopeIcon
																className="h-4 w-4 mr-1 text-muted-foreground"
																aria-hidden="true"
															/>
															<span className="break-all">
																{lead.inquiry_email || 'N/A'}
															</span>
														</p>
														<p className="text-xs text-muted-foreground mt-0.5">
															Email ID of person from whom inquiry was received
														</p>
													</div>
													<div className="lg:col-span-2 xl:col-span-3">
														<p className={FIELD_LABEL}>CC Emails</p>
														<p className={cn(FIELD_VALUE, 'flex items-start')}>
															<EnvelopeIcon
																className="h-4 w-4 mr-1 mt-0.5 text-muted-foreground flex-shrink-0"
																aria-hidden="true"
															/>
															<span className="break-all">
																{lead.cc_emails || 'N/A'}
															</span>
														</p>
														<p className="text-xs text-muted-foreground mt-0.5">
															Additional email IDs (comma-separated)
														</p>
													</div>
												</div>
											</section>

											<section
												aria-labelledby="lead-project-heading"
												className={CARD}
											>
												<h2
													id="lead-project-heading"
													className="text-lg font-medium text-foreground mb-4 flex items-center"
												>
													<DocumentTextIcon
														className="h-5 w-5 mr-2 text-muted-foreground"
														aria-hidden="true"
													/>
													Project Details
												</h2>
												<div className="space-y-4">
													<div>
														<p className={FIELD_LABEL}>Project Description</p>
														<p
															className={cn(
																FIELD_VALUE,
																'bg-muted p-3 rounded-md break-words'
															)}
														>
															{lead.project_description ||
																'No description provided'}
														</p>
													</div>
													<div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
														<div>
															<p className={FIELD_LABEL}>Enquiry Type</p>
															<p className={FIELD_VALUE}>
																{lead.enquiry_type || 'N/A'}
															</p>
														</div>
														<div>
															<p className={FIELD_LABEL}>Lead Source</p>
															<p className={FIELD_VALUE}>
																{lead.lead_source || 'N/A'}
															</p>
														</div>
													</div>
													{lead.notes ? (
														<div>
															<p className={FIELD_LABEL}>Notes</p>
															<p
																className={cn(
																	FIELD_VALUE,
																	'bg-muted p-3 rounded-md break-words'
																)}
															>
																{lead.notes}
															</p>
														</div>
													) : null}
												</div>
											</section>
										</>
									) : null}

									<DuplicateReview lead={lead} />
									<OwnershipHistory
										history={lead.ownership_history ?? []}
										ownerNameById={ownerNames}
									/>
									<div className={CARD}>
										<h2 className="text-lg font-medium text-foreground mb-4">
											Log activity
										</h2>
										{/* A converted Lead takes no Lead-side work: the form is
										    not offered, so nobody fills it in only to be
										    refused by the server. */}
										{lead.enquiry_status === 'Converted' ? (
											<p className="text-sm text-muted-foreground">
												This lead is converted, so no new activity is recorded
												here. The sales work continues on the linked proposal.
											</p>
										) : (
											<LeadActivityForm
												leadId={String(lead.id)}
												canRecord={canEdit}
											/>
										)}
									</div>
									<LeadTimeline leadId={String(lead.id)} enabled={canView} />
								</div>

								<div className="space-y-6 min-w-0">
									<section
										aria-labelledby="lead-summary-heading"
										className={CARD}
									>
										<h2
											id="lead-summary-heading"
											className="text-lg font-medium text-foreground mb-4"
										>
											Priority &amp; activity
										</h2>
										<div className="space-y-4">
											<div>
												<p className={FIELD_LABEL}>Priority</p>
												<p
													className={cn(
														'text-sm font-medium flex items-center',
														PRIORITY_TONES[
															lead.priority?.toLowerCase() ?? ''
														] ?? 'text-muted-foreground'
													)}
												>
													<FlagIcon
														className="h-4 w-4 mr-1"
														aria-hidden="true"
													/>
													{lead.priority?.toUpperCase() || 'N/A'}
												</p>
											</div>
											<div>
												<p className={FIELD_LABEL}>Enquiry Date</p>
												<p className={cn(FIELD_VALUE, 'flex items-center')}>
													<CalendarIcon
														className="h-4 w-4 mr-1 text-muted-foreground"
														aria-hidden="true"
													/>
													{formatDate(lead.enquiry_date)}
												</p>
											</div>
											<div>
												<p className={FIELD_LABEL}>Next follow-up</p>
												<p className={FIELD_VALUE}>
													{formatDate(
														lead.next_action_date ?? lead.follow_up_date
													)}
												</p>
												<p className="text-xs text-muted-foreground mt-0.5">
													{lead.enquiry_status === 'Converted'
														? 'The next action is on the Proposal'
														: lead.next_action_type
															? `Next action: ${lead.next_action_type}`
															: 'No next action scheduled'}
												</p>
											</div>
											<div>
												<p className={FIELD_LABEL}>Last successful contact</p>
												<p className={FIELD_VALUE}>
													{formatDateTime(lead.last_contact_at)}
												</p>
											</div>
											<div>
												<p className={FIELD_LABEL}>Latest activity</p>
												<p className={FIELD_VALUE}>
													{formatDateTime(lead.latest_activity_at)}
												</p>
												<p className="text-xs text-muted-foreground mt-0.5">
													{lead.latest_activity_outcome
														? `Latest outcome: ${lead.latest_activity_outcome}`
														: 'No outcome recorded yet'}
												</p>
											</div>
											<div>
												<p className={FIELD_LABEL}>Completed activities</p>
												<p className={FIELD_VALUE}>{lead.activity_count}</p>
											</div>
										</div>
									</section>

									<LeadProposalProgressPanel
										progress={lead.proposal_progress ?? null}
									/>

									<div id="lead-proposal" className="scroll-mt-6">
										<LeadConversionAction lead={lead} canConvert={canConvert} />
									</div>

									<div id="lead-owner" className={cn(CARD, 'scroll-mt-6')}>
										<h2 className="text-lg font-medium text-foreground mb-4">
											Lead Owner
										</h2>
										<p className="text-sm text-foreground mb-3">
											{lead.owner_name ?? 'Unassigned intake'}
										</p>
										<LeadAssignForm lead={lead} canAssign={canAssign} />
									</div>

									<section
										aria-labelledby="lead-timeline-heading"
										className={CARD}
									>
										<h2
											id="lead-timeline-heading"
											className="text-lg font-medium text-foreground mb-4"
										>
											Timeline
										</h2>
										<div className="space-y-3">
											<div className="flex justify-between items-center gap-3 text-sm">
												<span className="text-muted-foreground">Created:</span>
												<span className="text-foreground text-right">
													{formatDate(lead.created_at)}
												</span>
											</div>
											{lead.updated_at &&
											lead.updated_at !== lead.created_at ? (
												<div className="flex justify-between items-center gap-3 text-sm">
													<span className="text-muted-foreground">
														Last Updated:
													</span>
													<span className="text-foreground text-right">
														{formatDate(lead.updated_at)}
													</span>
												</div>
											) : null}
										</div>
									</section>

									<section
										aria-labelledby="lead-information-heading"
										className={CARD}
									>
										<h2
											id="lead-information-heading"
											className="text-lg font-medium text-foreground mb-4"
										>
											Lead Information
										</h2>
										<div className="space-y-3">
											<div className="flex justify-between items-center gap-3 text-sm">
												<span className="text-muted-foreground">Lead ID:</span>
												<span className="text-foreground font-mono">
													#{lead.id}
												</span>
											</div>
											{lead.lead_id ? (
												<div className="flex justify-between items-center gap-3 text-sm">
													<span className="text-muted-foreground">
														Lead number:
													</span>
													<span className="text-foreground font-mono break-all text-right">
														{lead.lead_id}
													</span>
												</div>
											) : null}
										</div>
									</section>
								</div>
							</div>
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}
