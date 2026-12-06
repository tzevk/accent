'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiPut } from '@/lib/api-client';
import { formatDateInput } from '@/lib/format';
import { cn } from '@/lib/cn';
import { isActiveLeadStage } from '@/lib/lead-stages';
import {
	leadKeys,
	useCompanyDirectory,
	type CompanyDirectoryRow,
} from '@/components/leads/queries';
import type { LeadDetail } from '@/components/leads/types';
import { ChevronDownIcon, ChevronUpIcon } from '@heroicons/react/24/outline';

interface LeadDetailsEditorProps {
	lead: LeadDetail;
	canEdit: boolean;
	onCancel: () => void;
	onSaved: () => void;
}

interface DetailsFormFields {
	lead_id: string;
	company_name: string;
	contact_name: string;
	designation: string;
	city: string;
	phone: string;
	lead_source: string;
	contact_email: string;
	inquiry_email: string;
	cc_emails: string;
	priority: string;
	enquiry_type: string;
	enquiry_date: string;
	follow_up_date: string;
	project_description: string;
	notes: string;
}

const ENQUIRY_TYPE_OPTIONS = [
	'Email',
	'Call',
	'Website',
	'Justdial',
	'Referral',
	'LinkedIn',
	'Other',
] as const;

const PRIORITY_OPTIONS = ['Low', 'Medium', 'High'] as const;

const FIELD_ORDER: Array<keyof DetailsFormFields> = [
	'lead_id',
	'company_name',
	'contact_name',
	'designation',
	'city',
	'phone',
	'lead_source',
	'contact_email',
	'inquiry_email',
	'cc_emails',
	'priority',
	'enquiry_type',
	'enquiry_date',
	'follow_up_date',
	'project_description',
	'notes',
];

const inputClass =
	'w-full min-w-0 px-3 py-2 rounded-md border border-border bg-background text-foreground text-sm focus:outline-none focus:ring-2 focus:ring-ring focus:border-transparent';
const labelClass = 'block text-sm font-medium text-foreground mb-1';
const helperClass = 'mt-1 text-xs text-muted-foreground';

/** The field values of a Lead as the ordinary edit form holds them. */
function leadToFields(lead: LeadDetail): DetailsFormFields {
	return {
		lead_id: lead.lead_id ?? '',
		company_name: lead.company_name ?? '',
		contact_name: lead.contact_name ?? '',
		designation: lead.designation ?? '',
		city: lead.city ?? '',
		phone: lead.phone ?? '',
		lead_source: lead.lead_source ?? '',
		contact_email: lead.contact_email ?? '',
		inquiry_email: lead.inquiry_email ?? '',
		cc_emails: lead.cc_emails ?? '',
		priority: lead.priority ?? '',
		enquiry_type: lead.enquiry_type ?? '',
		enquiry_date: formatDateInput(lead.enquiry_date),
		follow_up_date: formatDateInput(lead.follow_up_date),
		project_description: lead.project_description ?? '',
		notes: lead.notes ?? '',
	};
}

/**
 * The ordinary details an operator corrects on a Lead. Stage and owner are
 * deliberately absent: the Lead Stage control and the Lead Owner panel are
 * the one authority for those decisions. Only changed fields are sent, so a
 * concurrent refetch can never write back a stage or an owner that this form
 * never edited.
 */
export default function LeadDetailsEditor({
	lead,
	canEdit,
	onCancel,
	onSaved,
}: LeadDetailsEditorProps) {
	const queryClient = useQueryClient();
	const [initialFields, setInitialFields] = useState<DetailsFormFields>(() =>
		leadToFields(lead)
	);
	const [fields, setFields] = useState<DetailsFormFields>(initialFields);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [showCompanyDirectory, setShowCompanyDirectory] = useState(false);
	const companyInputRef = useRef<HTMLInputElement>(null);
	const errorRef = useRef<HTMLDivElement>(null);
	const companiesQuery = useCompanyDirectory(canEdit);
	const companies = companiesQuery.data?.data ?? [];
	const converted = lead.enquiry_status === 'Converted';
	const disqualified = lead.enquiry_status === 'Disqualified';
	const closed = converted || disqualified;
	const dateEditable = !closed;
	const followUpRequired =
		dateEditable && isActiveLeadStage(lead.enquiry_status);
	const serverFollowUpDate = formatDateInput(lead.follow_up_date);
	const [previousFollowUp, setPreviousFollowUp] = useState(() => ({
		followUpDate: serverFollowUpDate,
		closed,
	}));

	// A stage decision elsewhere in the workspace can cancel or schedule this
	// Lead's work while the editor holds unsaved details. When the
	// authoritative date changes, or the Lead closes, refresh only the
	// follow-up date draft and its comparison baseline; every other draft
	// value stays put. Active-to-active changes that keep the date leave a
	// manually edited date alone.
	if (
		previousFollowUp.followUpDate !== serverFollowUpDate ||
		previousFollowUp.closed !== closed
	) {
		const dateChanged = previousFollowUp.followUpDate !== serverFollowUpDate;
		const justClosed = !previousFollowUp.closed && closed;
		setPreviousFollowUp({
			followUpDate: serverFollowUpDate,
			closed,
		});
		if (dateChanged || justClosed) {
			setFields((previous) =>
				previous.follow_up_date === serverFollowUpDate
					? previous
					: { ...previous, follow_up_date: serverFollowUpDate }
			);
			setInitialFields((previous) =>
				previous.follow_up_date === serverFollowUpDate
					? previous
					: { ...previous, follow_up_date: serverFollowUpDate }
			);
		}
	}

	const saveMutation = useMutation<
		{ success: boolean },
		Error,
		Record<string, string>
	>({
		mutationFn: (payload) =>
			apiPut<{ success: boolean }>(`/api/leads/${lead.id}`, payload),
		onSuccess: async () => {
			try {
				await queryClient.invalidateQueries({ queryKey: leadKeys.all });
			} catch {
				// The save is committed. A failed refresh must not keep the
				// editor open over a draft it has already written.
			}
			onSaved();
		},
		onError: (error) => setSaveError(error.message),
	});

	const changedFields = (): Record<string, string> => {
		const payload: Record<string, string> = {};
		for (const key of FIELD_ORDER) {
			// A closed Lead schedules no new work, even if its date draft was
			// edited before the stage changed.
			if (key === 'follow_up_date' && !dateEditable) continue;
			if (fields[key] !== initialFields[key]) payload[key] = fields[key];
		}
		return payload;
	};
	const saving = saveMutation.isPending;

	// The editor owns the first field's focus when it opens, so the operator
	// lands where the ordinary edit begins.
	useEffect(() => {
		companyInputRef.current?.focus();
	}, []);

	// A failed save keeps every draft value and points the reader at the
	// error summary instead of leaving focus on a button with no explanation.
	useEffect(() => {
		if (saveError) errorRef.current?.focus();
	}, [saveError]);

	const setField = (name: keyof DetailsFormFields, value: string): void => {
		setFields((previous) => ({ ...previous, [name]: value }));
		setSaveError(null);
	};

	const chooseCompany = (company: CompanyDirectoryRow): void => {
		setFields((previous) => ({
			...previous,
			company_name: company.company_name || previous.company_name || '',
			city: company.city || previous.city || '',
			phone: company.phone || company.mobile_number || previous.phone || '',
			contact_email: company.email || previous.contact_email || '',
			contact_name: company.contact_person || previous.contact_name || '',
			designation: company.designation || previous.designation || '',
		}));
		setShowCompanyDirectory(false);
		setSaveError(null);
		companyInputRef.current?.focus();
	};

	const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
		event.preventDefault();
		setSaveError(null);
		if (!canEdit) {
			setSaveError('You do not have permission to update leads.');
			return;
		}
		const payload = changedFields();
		if (Object.keys(payload).length === 0) {
			setSaveError('Change at least one field before saving.');
			return;
		}
		saveMutation.mutate(payload);
	};

	const companySearch = fields.company_name.trim().toLowerCase();
	const companyMatches = companies.filter((company) =>
		(company.company_name || '').toLowerCase().includes(companySearch)
	);
	const enquiryTypeOptions = (
		ENQUIRY_TYPE_OPTIONS as readonly string[]
	).includes(fields.enquiry_type)
		? ENQUIRY_TYPE_OPTIONS
		: fields.enquiry_type
			? [fields.enquiry_type, ...ENQUIRY_TYPE_OPTIONS]
			: ENQUIRY_TYPE_OPTIONS;
	const priorityOptions = (PRIORITY_OPTIONS as readonly string[]).includes(
		fields.priority
	)
		? PRIORITY_OPTIONS
		: fields.priority
			? [fields.priority, ...PRIORITY_OPTIONS]
			: PRIORITY_OPTIONS;

	return (
		<section
			aria-labelledby="lead-details-editor-heading"
			className="bg-card text-card-foreground rounded-lg border border-border p-6 min-w-0"
		>
			<form
				onSubmit={handleSubmit}
				aria-labelledby="lead-details-editor-heading"
				className="space-y-6"
			>
				<div className="flex flex-wrap items-start justify-between gap-3">
					<div className="min-w-0">
						<h2
							id="lead-details-editor-heading"
							className="text-lg font-semibold text-foreground"
						>
							Edit details
						</h2>
						<p className="mt-1 text-sm text-muted-foreground">
							Correct the company, contact, enquiry, and next follow-up. The
							Lead Stage and the Lead Owner have their own controls.
						</p>
						{!canEdit ? (
							<p className="mt-2 text-sm text-muted-foreground">
								You do not have permission to edit this lead.
							</p>
						) : null}
					</div>
				</div>

				<fieldset
					disabled={!canEdit || saving}
					className="min-w-0 space-y-6 border-0 p-0 m-0"
				>
					<legend className="sr-only">Lead details fields</legend>

					<section aria-labelledby="lead-details-company-heading">
						<h3
							id="lead-details-company-heading"
							className="text-sm font-semibold text-foreground pb-2 border-b border-border"
						>
							Company
						</h3>
						<div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4">
							<div className="md:col-span-2">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<label htmlFor="lead-details-company" className={labelClass}>
										Company Name{' '}
										<span className="text-destructive" aria-hidden="true">
											*
										</span>
									</label>
									<button
										type="button"
										onClick={() => setShowCompanyDirectory((open) => !open)}
										aria-expanded={showCompanyDirectory}
										aria-controls="lead-details-company-suggestions"
										className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
									>
										{showCompanyDirectory
											? 'Hide company directory'
											: 'Browse company directory'}
										{showCompanyDirectory ? (
											<ChevronUpIcon
												className="h-3.5 w-3.5"
												aria-hidden="true"
											/>
										) : (
											<ChevronDownIcon
												className="h-3.5 w-3.5"
												aria-hidden="true"
											/>
										)}
									</button>
								</div>
								<input
									ref={companyInputRef}
									id="lead-details-company"
									type="text"
									name="company_name"
									value={fields.company_name}
									onChange={(event) =>
										setField('company_name', event.target.value)
									}
									autoComplete="organization"
									required
									aria-describedby="lead-details-company-help"
									className={inputClass}
								/>
								<p id="lead-details-company-help" className={helperClass}>
									Required. Choose a company from the directory to fill its
									contact details, or keep typing to enter one manually.
								</p>

								{showCompanyDirectory ? (
									<div
										id="lead-details-company-suggestions"
										className="mt-2 rounded-md border border-border bg-popover text-popover-foreground"
									>
										<p className="px-3 py-2 text-xs text-muted-foreground border-b border-border">
											{companiesQuery.isPending
												? 'Loading the company directory…'
												: companySearch
													? `Companies matching “${fields.company_name.trim()}”`
													: 'All companies in the directory'}
										</p>
										{companiesQuery.isError ? (
											<p className="px-3 py-3 text-sm text-muted-foreground">
												The company directory could not be loaded. Keep typing
												to enter the company manually.
											</p>
										) : companiesQuery.isPending ? null : companyMatches.length >
										  0 ? (
											<ul className="max-h-60 overflow-y-auto py-1">
												{companyMatches.map((company) => (
													<li key={company.id}>
														<button
															type="button"
															onClick={() => chooseCompany(company)}
															className="w-full text-left px-3 py-2 text-sm text-foreground hover:bg-muted focus:outline-none focus-visible:bg-muted"
														>
															<span className="block font-medium break-words">
																{company.company_name}
															</span>
															<span className="block text-xs text-muted-foreground break-words">
																{company.city
																	? `${company.city}${company.state ? `, ${company.state}` : ''}`
																	: company.state || 'Location not recorded'}
															</span>
														</button>
													</li>
												))}
											</ul>
										) : (
											<p className="px-3 py-3 text-sm text-muted-foreground">
												No matching company. Keep typing to enter it manually.
											</p>
										)}
									</div>
								) : null}
							</div>

							<div>
								<label htmlFor="lead-details-number" className={labelClass}>
									Lead ID
								</label>
								<input
									id="lead-details-number"
									type="text"
									name="lead_id"
									value={fields.lead_id}
									onChange={(event) => setField('lead_id', event.target.value)}
									autoComplete="off"
									className={inputClass}
								/>
							</div>
							<div>
								<label htmlFor="lead-details-source" className={labelClass}>
									Lead Source
								</label>
								<input
									id="lead-details-source"
									type="text"
									name="lead_source"
									value={fields.lead_source}
									onChange={(event) =>
										setField('lead_source', event.target.value)
									}
									autoComplete="off"
									className={inputClass}
								/>
							</div>
							<div>
								<label htmlFor="lead-details-city" className={labelClass}>
									City
								</label>
								<input
									id="lead-details-city"
									type="text"
									name="city"
									value={fields.city}
									onChange={(event) => setField('city', event.target.value)}
									autoComplete="address-level2"
									className={inputClass}
								/>
							</div>
						</div>
					</section>

					<section aria-labelledby="lead-details-contact-heading">
						<h3
							id="lead-details-contact-heading"
							className="text-sm font-semibold text-foreground pb-2 border-b border-border"
						>
							Contact
						</h3>
						<div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4">
							<div>
								<label htmlFor="lead-details-contact" className={labelClass}>
									Contact Name
								</label>
								<input
									id="lead-details-contact"
									type="text"
									name="contact_name"
									value={fields.contact_name}
									onChange={(event) =>
										setField('contact_name', event.target.value)
									}
									autoComplete="name"
									className={inputClass}
								/>
							</div>
							<div>
								<label
									htmlFor="lead-details-designation"
									className={labelClass}
								>
									Designation
								</label>
								<input
									id="lead-details-designation"
									type="text"
									name="designation"
									value={fields.designation}
									onChange={(event) =>
										setField('designation', event.target.value)
									}
									autoComplete="organization-title"
									className={inputClass}
								/>
							</div>
							<div>
								<label htmlFor="lead-details-phone" className={labelClass}>
									Phone Number
								</label>
								<input
									id="lead-details-phone"
									type="tel"
									name="phone"
									value={fields.phone}
									onChange={(event) => setField('phone', event.target.value)}
									autoComplete="tel"
									className={inputClass}
								/>
							</div>
							<div>
								<label htmlFor="lead-details-email" className={labelClass}>
									Contact Email
								</label>
								<input
									id="lead-details-email"
									type="email"
									name="contact_email"
									value={fields.contact_email}
									onChange={(event) =>
										setField('contact_email', event.target.value)
									}
									autoComplete="email"
									className={inputClass}
								/>
							</div>
							<div>
								<label
									htmlFor="lead-details-inquiry-email"
									className={labelClass}
								>
									Inquiry Email
								</label>
								<input
									id="lead-details-inquiry-email"
									type="email"
									name="inquiry_email"
									value={fields.inquiry_email}
									onChange={(event) =>
										setField('inquiry_email', event.target.value)
									}
									autoComplete="email"
									aria-describedby="lead-details-inquiry-email-help"
									className={inputClass}
								/>
								<p id="lead-details-inquiry-email-help" className={helperClass}>
									Email ID of the person from whom the inquiry was received.
								</p>
							</div>
							<div>
								<label htmlFor="lead-details-cc" className={labelClass}>
									CC Emails
								</label>
								<input
									id="lead-details-cc"
									type="text"
									name="cc_emails"
									value={fields.cc_emails}
									onChange={(event) =>
										setField('cc_emails', event.target.value)
									}
									autoComplete="off"
									aria-describedby="lead-details-cc-help"
									className={inputClass}
								/>
								<p id="lead-details-cc-help" className={helperClass}>
									Additional email IDs, comma-separated.
								</p>
							</div>
						</div>
					</section>

					<section aria-labelledby="lead-details-enquiry-heading">
						<h3
							id="lead-details-enquiry-heading"
							className="text-sm font-semibold text-foreground pb-2 border-b border-border"
						>
							Enquiry
						</h3>
						<div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4">
							<div>
								<label htmlFor="lead-details-priority" className={labelClass}>
									Priority
								</label>
								<select
									id="lead-details-priority"
									name="priority"
									value={fields.priority}
									onChange={(event) => setField('priority', event.target.value)}
									className={inputClass}
								>
									{fields.priority === '' ? (
										<option value="">Not set</option>
									) : null}
									{priorityOptions.map((option) => (
										<option key={option} value={option}>
											{option}
										</option>
									))}
								</select>
							</div>
							<div>
								<label htmlFor="lead-details-type" className={labelClass}>
									Enquiry Type
								</label>
								<select
									id="lead-details-type"
									name="enquiry_type"
									value={fields.enquiry_type}
									onChange={(event) =>
										setField('enquiry_type', event.target.value)
									}
									className={inputClass}
								>
									<option value="">Not set</option>
									{enquiryTypeOptions.map((option) => (
										<option key={option} value={option}>
											{option}
										</option>
									))}
								</select>
							</div>
							<div>
								<label
									htmlFor="lead-details-enquiry-date"
									className={labelClass}
								>
									Enquiry Date
								</label>
								<input
									id="lead-details-enquiry-date"
									type="date"
									name="enquiry_date"
									value={fields.enquiry_date}
									onChange={(event) =>
										setField('enquiry_date', event.target.value)
									}
									className={inputClass}
								/>
							</div>
							<div>
								{converted ? (
									<>
										<span className={labelClass}>Next follow-up date</span>
										<p
											id="lead-details-follow-up-help"
											className="text-sm text-muted-foreground"
										>
											This lead is converted. The work continues on the linked
											proposal, so no new next action is scheduled here.
										</p>
									</>
								) : disqualified ? (
									<>
										<span className={labelClass}>Next follow-up date</span>
										<p
											id="lead-details-follow-up-help"
											className="text-sm text-muted-foreground"
										>
											This Lead is disqualified. No new Lead Next Action is
											scheduled while it is closed; reopen it first.
										</p>
									</>
								) : (
									<>
										<label
											htmlFor="lead-details-follow-up"
											className={labelClass}
										>
											Next follow-up date{' '}
											{followUpRequired ? (
												<span className="text-destructive" aria-hidden="true">
													*
												</span>
											) : null}
										</label>
										<input
											id="lead-details-follow-up"
											type="date"
											name="follow_up_date"
											value={fields.follow_up_date}
											onChange={(event) =>
												setField('follow_up_date', event.target.value)
											}
											required={followUpRequired}
											aria-describedby="lead-details-follow-up-help"
											className={inputClass}
										/>
										<p id="lead-details-follow-up-help" className={helperClass}>
											{followUpRequired
												? 'Required while this Lead is at an active stage. An unchanged existing date stays valid.'
												: 'Optional. A dated next action keeps this Lead in the active queue.'}
										</p>
									</>
								)}
							</div>
						</div>
					</section>

					<section aria-labelledby="lead-details-notes-heading">
						<h3
							id="lead-details-notes-heading"
							className="text-sm font-semibold text-foreground pb-2 border-b border-border"
						>
							Project and notes
						</h3>
						<div className="mt-4 grid grid-cols-1 gap-4">
							<div>
								<label htmlFor="lead-details-project" className={labelClass}>
									Project Description
								</label>
								<textarea
									id="lead-details-project"
									name="project_description"
									value={fields.project_description}
									onChange={(event) =>
										setField('project_description', event.target.value)
									}
									rows={3}
									className={inputClass}
								/>
							</div>
							<div>
								<label htmlFor="lead-details-notes" className={labelClass}>
									Notes
								</label>
								<textarea
									id="lead-details-notes"
									name="notes"
									value={fields.notes}
									onChange={(event) => setField('notes', event.target.value)}
									rows={4}
									className={inputClass}
								/>
							</div>
						</div>
					</section>
				</fieldset>

				<div aria-live="polite">
					{saveError ? (
						<div
							ref={errorRef}
							id="lead-details-editor-error"
							role="alert"
							tabIndex={-1}
							className={cn(
								'rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive',
								'focus:outline-none focus:ring-2 focus:ring-destructive'
							)}
						>
							{saveError}
						</div>
					) : null}
				</div>

				<div className="flex flex-wrap items-center justify-end gap-3 border-t border-border pt-4">
					<button
						type="button"
						onClick={onCancel}
						disabled={saving}
						className="px-4 py-2 text-sm rounded-md border border-border text-foreground hover:bg-muted disabled:opacity-50"
					>
						Cancel
					</button>
					<button
						type="submit"
						disabled={saving || !canEdit}
						aria-describedby={
							saveError ? 'lead-details-editor-error' : undefined
						}
						className="px-4 py-2 text-sm font-semibold rounded-md bg-[#64126D] text-white hover:bg-[#52105a] disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
					>
						{saving ? 'Saving…' : 'Save details'}
					</button>
				</div>
			</form>
		</section>
	);
}
