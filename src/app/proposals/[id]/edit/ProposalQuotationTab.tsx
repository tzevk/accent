'use client';

import {
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
	ArrowPathIcon,
	ArrowTopRightOnSquareIcon,
	CheckCircleIcon,
	DocumentDuplicateIcon,
	ExclamationCircleIcon,
	EyeIcon,
	LockClosedIcon,
	MinusCircleIcon,
	XMarkIcon,
} from '@heroicons/react/24/outline';
import { ApiError, apiGet, apiPost, apiPut } from '@/lib/api-client';
import { cn } from '@/lib/cn';
import { formatDateTimeNumeric } from '@/lib/format';
import {
	createQuotationContent,
	formatQuotationRevision,
	getQuotationTotals,
	quotationSections,
	validateQuotationRevision,
	type QuotationContent,
	type QuotationSectionDefinition,
	type QuotationSectionId,
	type QuotationTotals,
} from '@/lib/proposals/quotation';
import { renderQuotationHtml } from '@/lib/proposals/quotation-document';
import QuotationSectionEditor, {
	type QuotationGeneratedRow,
} from './QuotationSectionEditor';

interface ProposalQuotationTabProps {
	proposalId: string | number;
	proposalTitle?: string;
	canEdit?: boolean;
}

interface RevisionSummary {
	number: number;
	savedAt: string;
}

interface DraftRecord {
	version: number;
	content: QuotationContent;
}

interface QuotationIndexResponse {
	success: true;
	draft: DraftRecord | null;
	revisions: RevisionSummary[];
	proposalTitle: string;
}

interface QuotationDraftResponse {
	success: true;
	draft: DraftRecord;
}

interface QuotationRevisionRecord extends RevisionSummary {
	content: QuotationContent;
}

interface QuotationRevisionResponse {
	success: true;
	revision: QuotationRevisionRecord;
}

interface SavePayload {
	version: number;
	expectedRevision: number | null;
	content: QuotationContent;
}

interface ValidationIssue {
	sectionId: QuotationSectionId | null;
	message: string;
}

interface SaveFailure {
	kind: 'conflict' | 'issues' | 'error';
	message: string;
	issues: ValidationIssue[];
}

const SECTION_BY_ID: ReadonlyMap<
	QuotationSectionId,
	QuotationSectionDefinition
> = new Map(
	quotationSections.map(
		(section) =>
			[section.id, section] as [QuotationSectionId, QuotationSectionDefinition]
	)
);

const SECTION_NUMBERS: ReadonlyMap<QuotationSectionId, number> = new Map(
	quotationSections.map(
		(section, index) => [section.id, index + 1] as [QuotationSectionId, number]
	)
);

const NAV_GROUP_LABELS = [
	'Engineering scope',
	'Deliverables & delivery',
	'Terms & commercials',
] as const;

const NAV_GROUP_SIZE = Math.ceil(
	quotationSections.length / NAV_GROUP_LABELS.length
);

const NAV_GROUPS = NAV_GROUP_LABELS.map((label, index) => ({
	label,
	sections: quotationSections.slice(
		index * NAV_GROUP_SIZE,
		(index + 1) * NAV_GROUP_SIZE
	),
})).filter((group) => group.sections.length > 0);

function latestRevisionNumber(
	revisions: readonly RevisionSummary[]
): number | null {
	let latest: number | null = null;
	for (const revision of revisions) {
		if (latest === null || revision.number > latest) {
			latest = revision.number;
		}
	}
	return latest;
}

function issueSectionId(value: unknown): QuotationSectionId | null {
	for (const section of quotationSections) {
		if (section.id === value) return section.id;
	}
	return null;
}

function readValidationIssues(error: unknown): ValidationIssue[] {
	if (!(error instanceof ApiError)) return [];
	const details = error.details;
	if (!details || typeof details !== 'object' || !('issues' in details)) {
		return [];
	}
	const raw = details.issues;
	if (!Array.isArray(raw)) return [];

	return raw.flatMap((entry): ValidationIssue[] => {
		if (!entry || typeof entry !== 'object') return [];
		if (!('message' in entry) || typeof entry.message !== 'string') return [];
		return [
			{
				sectionId:
					'sectionId' in entry ? issueSectionId(entry.sectionId) : null,
				message: entry.message,
			},
		];
	});
}

function milestoneIsComplete(milestoneTotal: string): boolean {
	const value = Number.parseFloat(milestoneTotal.replace('%', '').trim());
	return Number.isFinite(value) && Math.abs(value - 100) < 0.0001;
}

function sectionTitle(sectionId: QuotationSectionId): string {
	const definition = SECTION_BY_ID.get(sectionId);
	const number = SECTION_NUMBERS.get(sectionId);
	if (!definition || !number) return `Section ${sectionId}`;
	return `Section ${number}: ${definition.title}`;
}

function CalculatedSummary({
	sectionId,
	totals,
}: {
	sectionId: QuotationSectionId;
	totals: QuotationTotals;
}) {
	if (sectionId === '7') {
		return (
			<aside
				aria-label="Calculated licensing total"
				className="mt-6 rounded-lg border border-primary/20 bg-primary/5 p-4"
			>
				<h3 className="text-sm font-semibold text-foreground">
					Calculated licensing total
				</h3>
				<p className="mt-1 text-xl font-semibold tabular-nums text-primary">
					{totals.licensingTotal}
				</p>
				<p className="mt-1 text-xs text-muted-foreground">
					Read-only total of the licensing amount column. It links to Section 17
					and is never duplicated as a stored row.
				</p>
			</aside>
		);
	}

	if (sectionId === '17') {
		return (
			<aside
				aria-label="Calculated professional fees"
				className="mt-6 rounded-lg border border-primary/20 bg-primary/5 p-4"
			>
				<h3 className="text-sm font-semibold text-foreground">
					Calculated professional fees
				</h3>
				<p className="mt-1 text-xl font-semibold tabular-nums text-primary">
					{totals.professionalFees}
				</p>
				<p className="mt-1 text-sm text-foreground">
					{totals.professionalFeesInWords}
				</p>
				<p className="mt-2 text-xs text-muted-foreground">
					The total adds the Section 17 rows to the Section 7 licensing package.{' '}
					{totals.hasLicensing
						? `The generated licensing row above shows ${totals.licensingTotal}.`
						: 'No licensing amount is included yet.'}
				</p>
			</aside>
		);
	}

	if (sectionId === '18') {
		const complete = milestoneIsComplete(totals.milestoneTotal);
		return (
			<aside
				aria-label="Milestone percentage total"
				className={cn(
					'mt-6 rounded-lg border p-4',
					complete
						? 'border-emerald-600/30 bg-emerald-600/5'
						: 'border-amber-600/40 bg-amber-600/10'
				)}
			>
				<h3 className="text-sm font-semibold text-foreground">
					Milestone allocation
				</h3>
				<p
					className={cn(
						'mt-1 text-xl font-semibold tabular-nums',
						complete ? 'text-emerald-700' : 'text-amber-700'
					)}
				>
					{totals.milestoneTotal}
				</p>
				<p className="mt-1 text-sm text-foreground">
					{complete
						? 'The payment milestones total exactly 100%.'
						: 'The payment milestones must total exactly 100% before Save Revision.'}
				</p>
			</aside>
		);
	}

	return null;
}

export default function ProposalQuotationTab({
	proposalId,
	proposalTitle = '',
	canEdit = true,
}: ProposalQuotationTabProps) {
	const queryClient = useQueryClient();
	const baseUrl = useMemo(
		() => `/api/proposals/${proposalId}/quotation`,
		[proposalId]
	);
	const queryKey = useMemo(
		() => ['proposal-quotation', String(proposalId)] as const,
		[proposalId]
	);
	const fetchIndex = useCallback(
		() => apiGet<QuotationIndexResponse>(baseUrl),
		[baseUrl]
	);

	const [content, setContent] = useState<QuotationContent | null>(null);
	const [activeSectionId, setActiveSectionId] =
		useState<QuotationSectionId>('1');
	const [version, setVersion] = useState(0);
	const [expectedRevision, setExpectedRevision] = useState<number | null>(null);
	const [hasDraft, setHasDraft] = useState(false);
	const [isEditing, setIsEditing] = useState(true);
	const [dirty, setDirty] = useState(false);
	const [viewRevision, setViewRevision] =
		useState<QuotationRevisionRecord | null>(null);
	const [saveError, setSaveError] = useState<SaveFailure | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [previewOpen, setPreviewOpen] = useState(false);
	const [loadingRevision, setLoadingRevision] = useState<number | null>(null);
	const [reloadingLatest, setReloadingLatest] = useState(false);

	const initializedRef = useRef(false);
	const submissionLockRef = useRef(false);
	const saveErrorRef = useRef<HTMLDivElement>(null);
	const previewDialogRef = useRef<HTMLDialogElement>(null);
	const projectFieldId = useId();
	const basisFieldId = useId();
	const mobileSectionId = useId();
	const saveErrorTitleId = useId();
	const previewTitleId = useId();

	const quotationQuery = useQuery<QuotationIndexResponse, Error>({
		queryKey,
		queryFn: fetchIndex,
		enabled: Boolean(proposalId),
	});

	const focusSaveError = useCallback(() => {
		window.setTimeout(() => saveErrorRef.current?.focus(), 0);
	}, []);

	const handleSaveFailure = useCallback(
		(error: unknown, fallbackMessage: string) => {
			const issues = readValidationIssues(error);
			let kind: SaveFailure['kind'] = 'error';
			let message =
				error instanceof Error && error.message
					? error.message
					: fallbackMessage;

			if (error instanceof ApiError && error.status === 409) {
				kind = 'conflict';
				message =
					'Another tab or person changed this quotation. Your edits are still on this screen; load the latest server state before saving again.';
			} else if (error instanceof ApiError && error.status === 422) {
				kind = 'issues';
				message = 'Fix the highlighted sections before saving a revision.';
			}

			setNotice(null);
			setSaveError({ kind, message, issues });
			focusSaveError();
		},
		[focusSaveError]
	);

	const applySnapshot = useCallback(
		(data: QuotationIndexResponse) => {
			const title = data.proposalTitle || proposalTitle || '';
			const latest = latestRevisionNumber(data.revisions);
			setExpectedRevision(latest);
			setViewRevision(null);
			setPreviewOpen(false);
			setSaveError(null);
			setNotice(null);
			setDirty(false);

			if (data.draft) {
				setContent(data.draft.content);
				setVersion(data.draft.version);
				setHasDraft(true);
				setIsEditing(true);
				return;
			}

			setVersion(0);
			setHasDraft(false);
			setContent(createQuotationContent(title));
			setIsEditing(data.revisions.length === 0);
		},
		[proposalTitle]
	);

	useEffect(() => {
		if (!quotationQuery.data || initializedRef.current) return;
		initializedRef.current = true;
		applySnapshot(quotationQuery.data);
	}, [quotationQuery.data, applySnapshot]);

	useEffect(() => {
		if (!dirty) return;
		const warn = (event: BeforeUnloadEvent) => {
			event.preventDefault();
			event.returnValue = '';
		};
		window.addEventListener('beforeunload', warn);
		return () => window.removeEventListener('beforeunload', warn);
	}, [dirty]);

	useEffect(() => {
		const dialog = previewDialogRef.current;
		if (!dialog) return;
		if (previewOpen && !dialog.open) dialog.showModal();
		if (!previewOpen && dialog.open) dialog.close();
	}, [previewOpen]);

	const draftMutation = useMutation<
		QuotationDraftResponse,
		unknown,
		SavePayload
	>({
		mutationFn: (payload) => apiPut<QuotationDraftResponse>(baseUrl, payload),
		onSuccess: (response) => {
			setVersion(response.draft.version);
			setHasDraft(true);
			setIsEditing(true);
			setViewRevision(null);
			setDirty(false);
			setSaveError(null);
			setNotice('Draft saved. The parent proposal Save does not affect it.');
			queryClient.setQueryData<QuotationIndexResponse>(queryKey, (previous) =>
				previous
					? { ...previous, draft: response.draft }
					: {
							success: true,
							draft: response.draft,
							revisions: [],
							proposalTitle:
								proposalTitle || response.draft.content.projectTitle,
						}
			);
		},
		onError: (error) =>
			handleSaveFailure(error, 'Could not save the quotation draft.'),
		onSettled: () => {
			submissionLockRef.current = false;
		},
	});

	const publishMutation = useMutation<
		QuotationRevisionResponse,
		unknown,
		SavePayload
	>({
		mutationFn: (payload) =>
			apiPost<QuotationRevisionResponse>(baseUrl, payload),
		onSuccess: (response) => {
			const revision = response.revision;
			setVersion(0);
			setHasDraft(false);
			setExpectedRevision(revision.number);
			setDirty(false);
			setIsEditing(false);
			setViewRevision(revision);
			setSaveError(null);
			setNotice(
				`${formatQuotationRevision(revision.number)} saved. The draft was removed and saved revisions are read-only.`
			);
			queryClient.setQueryData<QuotationIndexResponse>(queryKey, (previous) => {
				const summary: RevisionSummary = {
					number: revision.number,
					savedAt: revision.savedAt,
				};
				const revisions = [
					summary,
					...(previous?.revisions ?? []).filter(
						(item) => item.number !== revision.number
					),
				].sort((left, right) => right.number - left.number);
				return {
					success: true,
					draft: null,
					revisions,
					proposalTitle:
						previous?.proposalTitle ||
						proposalTitle ||
						revision.content.projectTitle,
				};
			});
		},
		onError: (error) =>
			handleSaveFailure(error, 'Could not save this quotation revision.'),
		onSettled: () => {
			submissionLockRef.current = false;
		},
	});

	const pending = draftMutation.isPending || publishMutation.isPending;
	const conflictBlocked = saveError?.kind === 'conflict';
	const revisions = quotationQuery.data?.revisions ?? [];
	const latestRevision = latestRevisionNumber(revisions);
	const nextRevisionNumber = latestRevision === null ? 0 : latestRevision + 1;
	const displayContent = viewRevision?.content ?? content;
	const activeSection =
		SECTION_BY_ID.get(activeSectionId) ?? quotationSections[0];
	const activeValue = displayContent?.sections[activeSection.id] ?? null;

	const issues = useMemo(
		() => (displayContent ? validateQuotationRevision(displayContent) : []),
		[displayContent]
	);

	const issuesBySection = useMemo(() => {
		const grouped = new Map<QuotationSectionId, string[]>();
		for (const section of quotationSections) grouped.set(section.id, []);
		for (const issue of issues) {
			if (!issue.sectionId) continue;
			grouped.get(issue.sectionId)?.push(issue.message);
		}
		return grouped;
	}, [issues]);

	const generalIssues = useMemo(
		() => issues.filter((issue) => !issue.sectionId),
		[issues]
	);

	const readyCount = useMemo(() => {
		if (!displayContent) return 0;
		return quotationSections.filter((section) => {
			const value = displayContent.sections[section.id];
			if (!value) return false;
			if (!value.applicable) return true;
			return (issuesBySection.get(section.id)?.length ?? 0) === 0;
		}).length;
	}, [displayContent, issuesBySection]);

	const totals = useMemo(
		() => (displayContent ? getQuotationTotals(displayContent) : null),
		[displayContent]
	);

	const generatedRow: QuotationGeneratedRow | null =
		activeSection.id === '17' && totals?.hasLicensing
			? {
					label: 'PESO / Statutory Licensing Package (from Section 7)',
					amount: totals.licensingTotal,
				}
			: null;

	const previewHtml = useMemo(() => {
		if (!previewOpen || !content) return '';
		return renderQuotationHtml(content, {
			revisionNumber: nextRevisionNumber,
			draft: true,
		});
	}, [previewOpen, content, nextRevisionNumber]);

	const updateContent = useCallback(
		(updater: (current: QuotationContent) => QuotationContent) => {
			setContent((current) => (current ? updater(current) : current));
			setDirty(true);
			setNotice(null);
		},
		[]
	);

	const updateSection = useCallback(
		(
			sectionId: QuotationSectionId,
			next: QuotationContent['sections'][QuotationSectionId]
		) => {
			updateContent((current) => ({
				...current,
				sections: { ...current.sections, [sectionId]: next },
			}));
		},
		[updateContent]
	);

	const selectSection = (sectionId: QuotationSectionId) => {
		setActiveSectionId(sectionId);
		window.requestAnimationFrame(() => {
			document.getElementById(`quotation-section-${sectionId}`)?.focus();
		});
	};

	const saveDraft = () => {
		if (
			!content ||
			!canEdit ||
			pending ||
			viewRevision ||
			conflictBlocked ||
			submissionLockRef.current ||
			(!dirty && hasDraft)
		) {
			return;
		}
		submissionLockRef.current = true;
		draftMutation.mutate({ version, expectedRevision, content });
	};

	const saveRevision = () => {
		if (
			!content ||
			!canEdit ||
			pending ||
			viewRevision ||
			conflictBlocked ||
			submissionLockRef.current
		) {
			return;
		}
		const preflight = validateQuotationRevision(content);
		if (preflight.length > 0) {
			setNotice(null);
			setSaveError({
				kind: 'issues',
				message: 'Fix the highlighted sections before saving a revision.',
				issues: preflight,
			});
			focusSaveError();
			return;
		}
		submissionLockRef.current = true;
		publishMutation.mutate({ version, expectedRevision, content });
	};

	const reloadLatest = async () => {
		if (reloadingLatest) return;
		setReloadingLatest(true);
		try {
			const fresh = await queryClient.fetchQuery<QuotationIndexResponse>({
				queryKey,
				queryFn: fetchIndex,
				staleTime: 0,
			});
			applySnapshot(fresh);
			setNotice(
				'Loaded the latest server state. Local changes were discarded.'
			);
		} catch (error) {
			setNotice(null);
			setSaveError({
				kind: 'conflict',
				message:
					error instanceof Error && error.message
						? `Could not load the latest state: ${error.message} Your edits are still here; try loading again.`
						: 'Could not load the latest state. Your edits are still here; try loading again.',
				issues: [],
			});
			focusSaveError();
		} finally {
			setReloadingLatest(false);
		}
	};

	const openRevision = async (number: number) => {
		if (loadingRevision !== null) return;
		setLoadingRevision(number);
		try {
			const response = await queryClient.fetchQuery<QuotationRevisionResponse>({
				queryKey: [...queryKey, 'revision', number],
				queryFn: () =>
					apiGet<QuotationRevisionResponse>(baseUrl, {
						revision: number,
					}),
				staleTime: Infinity,
			});
			setViewRevision(response.revision);
			setPreviewOpen(false);
			setSaveError(null);
			setNotice(null);
		} catch (error) {
			handleSaveFailure(
				error,
				`Could not load ${formatQuotationRevision(number)}.`
			);
		} finally {
			setLoadingRevision(null);
		}
	};

	const startNewRevision = async () => {
		if (!canEdit || loadingRevision !== null) return;
		if (
			dirty &&
			!window.confirm(
				'Discard the current unsaved changes and copy the latest saved revision?'
			)
		) {
			return;
		}

		if (latestRevision === null) {
			setContent(
				createQuotationContent(
					quotationQuery.data?.proposalTitle || proposalTitle
				)
			);
			setVersion(0);
			setHasDraft(false);
			setExpectedRevision(null);
			setIsEditing(true);
			setViewRevision(null);
			setDirty(false);
			setSaveError(null);
			setNotice('Started a blank draft.');
			return;
		}

		setLoadingRevision(latestRevision);
		try {
			const response = await queryClient.fetchQuery<QuotationRevisionResponse>({
				queryKey: [...queryKey, 'revision', latestRevision],
				queryFn: () =>
					apiGet<QuotationRevisionResponse>(baseUrl, {
						revision: latestRevision,
					}),
				staleTime: 0,
			});
			setContent(response.revision.content);
			setVersion(0);
			setHasDraft(false);
			setExpectedRevision(response.revision.number);
			setIsEditing(true);
			setViewRevision(null);
			setDirty(false);
			setSaveError(null);
			setNotice(
				`Copied ${formatQuotationRevision(
					response.revision.number
				)} into a new draft. Save the draft to keep edits, or Save Revision to publish.`
			);
		} catch (error) {
			handleSaveFailure(
				error,
				`Could not copy ${formatQuotationRevision(latestRevision)}.`
			);
		} finally {
			setLoadingRevision(null);
		}
	};

	const errorTitle =
		saveError?.kind === 'conflict'
			? 'This quotation changed elsewhere'
			: saveError?.kind === 'issues'
				? 'Revision not saved'
				: 'Could not save quotation';

	const statusLabel = viewRevision
		? 'Saved revision'
		: hasDraft && dirty
			? 'Unsaved changes'
			: hasDraft
				? 'Draft saved'
				: isEditing
					? dirty
						? 'Unsaved draft'
						: 'New draft'
					: 'No draft';

	const currentLabel = formatQuotationRevision(
		viewRevision
			? viewRevision.number
			: isEditing
				? nextRevisionNumber
				: (latestRevision ?? 0)
	);

	const renderSectionNavigation = () => (
		<nav aria-label="Quotation sections">
			<div className="space-y-5">
				{NAV_GROUPS.map((group) => (
					<div key={group.label}>
						<h3 className="mb-2 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
							{group.label}
						</h3>
						<ul className="space-y-1">
							{group.sections.map((section) => {
								const sectionValue = displayContent?.sections[section.id];
								const applicable = sectionValue?.applicable ?? true;
								const sectionIssues = applicable
									? (issuesBySection.get(section.id) ?? [])
									: [];
								const statusId = `quotation-nav-status-${section.id}`;
								const statusText = !applicable
									? 'Not applicable'
									: sectionIssues.length > 0
										? `${sectionIssues.length} ${
												sectionIssues.length === 1 ? 'issue' : 'issues'
											}`
										: 'Ready';
								const active = activeSectionId === section.id;
								return (
									<li key={section.id}>
										<button
											type="button"
											onClick={() => selectSection(section.id)}
											aria-label={`Section ${SECTION_NUMBERS.get(
												section.id
											)}: ${section.title}`}
											aria-current={active ? 'true' : undefined}
											aria-describedby={statusId}
											className={cn(
												'flex w-full items-start gap-2.5 rounded-md border-l-2 px-2.5 py-2 text-left text-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
												active
													? 'border-primary bg-primary/10 font-medium text-primary'
													: 'border-transparent text-foreground hover:bg-muted'
											)}
										>
											<span className="mt-0.5 w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
												{SECTION_NUMBERS.get(section.id)}
											</span>
											<span className="min-w-0 flex-1 leading-snug">
												{section.title}
											</span>
											{!applicable ? (
												<MinusCircleIcon
													className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
													aria-hidden="true"
												/>
											) : sectionIssues.length > 0 ? (
												<ExclamationCircleIcon
													className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
													aria-hidden="true"
												/>
											) : (
												<CheckCircleIcon
													className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600"
													aria-hidden="true"
												/>
											)}
											<span id={statusId} className="sr-only">
												{statusText}
											</span>
										</button>
									</li>
								);
							})}
						</ul>
					</div>
				))}
			</div>
		</nav>
	);

	const renderRevisions = () => (
		<section
			aria-labelledby="quotation-revisions-heading"
			className="mt-5 rounded-xl border border-border bg-card p-4"
		>
			<div className="flex items-center justify-between gap-2">
				<h2
					id="quotation-revisions-heading"
					className="text-sm font-semibold text-foreground"
				>
					Saved revisions
				</h2>
				<span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
					{revisions.length}
				</span>
			</div>

			{revisions.length === 0 ? (
				<p className="mt-3 text-xs text-muted-foreground">
					No saved revisions yet. Save Revision creates Rev-00; drafts remain
					preview-only.
				</p>
			) : (
				<ul className="mt-3 space-y-2">
					{revisions.map((revision) => {
						const label = formatQuotationRevision(revision.number);
						const loading = loadingRevision === revision.number;
						return (
							<li
								key={revision.number}
								className="rounded-lg border border-border p-2.5"
							>
								<div className="flex items-start justify-between gap-2">
									<div className="min-w-0">
										<p className="text-sm font-semibold text-foreground">
											{label}
										</p>
										<p className="mt-0.5 text-xs text-muted-foreground">
											{formatDateTimeNumeric(revision.savedAt)}
										</p>
									</div>
									<div className="flex shrink-0 items-center gap-1">
										<button
											type="button"
											onClick={() => void openRevision(revision.number)}
											disabled={loadingRevision !== null}
											aria-label={`View ${label}`}
											className="rounded-md px-2 py-1 text-xs font-medium text-primary transition hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
										>
											{loading ? 'Loading…' : 'View'}
										</button>
										<a
											href={`${baseUrl}/print?revision=${revision.number}`}
											target="_blank"
											rel="noreferrer"
											aria-label={`Open PDF for ${label}`}
											className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-primary transition hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
										>
											PDF
											<ArrowTopRightOnSquareIcon
												className="h-3.5 w-3.5"
												aria-hidden="true"
											/>
										</a>
									</div>
								</div>
							</li>
						);
					})}
				</ul>
			)}

			{hasDraft ? (
				<p className="mt-3 text-xs text-muted-foreground">
					The saved draft is the pending next revision. It has no PDF until Save
					Revision publishes it.
				</p>
			) : revisions.length > 0 && viewRevision ? (
				<div className="mt-3 border-t border-border pt-3">
					<button
						type="button"
						onClick={() => void startNewRevision()}
						disabled={!canEdit || loadingRevision !== null}
						aria-label="New revision"
						className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
					>
						<DocumentDuplicateIcon className="h-4 w-4" aria-hidden="true" />
						New revision
					</button>
					<p className="mt-1.5 text-xs text-muted-foreground">
						Copies {formatQuotationRevision(latestRevision ?? 0)} into a new
						draft.
					</p>
				</div>
			) : null}
		</section>
	);

	return (
		<div className="space-y-5">
			<header className="flex flex-wrap items-start justify-between gap-4">
				<div className="min-w-0">
					<div className="flex items-center gap-2">
						<DocumentDuplicateIcon
							className="h-5 w-5 text-primary"
							aria-hidden="true"
						/>
						<h2 className="text-xl font-semibold text-foreground">Quotation</h2>
					</div>
					<p className="mt-1 text-sm text-muted-foreground">
						Revisioned quotation document, separate from Quotation details and
						the legacy exports.
					</p>
					<p className="mt-2 text-sm text-foreground">
						Current:{' '}
						<span className="font-semibold text-primary">{currentLabel}</span>{' '}
						<span className="ml-1 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
							{statusLabel}
						</span>
					</p>
					<p className="mt-1 text-xs text-muted-foreground">
						{isEditing || viewRevision ? (
							<>
								{readyCount} of {quotationSections.length} sections ready ·{' '}
								{revisions.length}{' '}
								{revisions.length === 1 ? 'saved revision' : 'saved revisions'}
							</>
						) : (
							<>Start a new revision from the latest saved document.</>
						)}
					</p>
				</div>

				<div className="flex flex-wrap items-center gap-2">
					{viewRevision ? (
						<>
							<button
								type="button"
								onClick={() => setViewRevision(null)}
								className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-2 text-sm font-medium text-foreground transition hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
							>
								Back to {hasDraft ? 'draft' : 'history'}
							</button>
							<a
								href={`${baseUrl}/print?revision=${viewRevision.number}`}
								target="_blank"
								rel="noreferrer"
								className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
							>
								<ArrowTopRightOnSquareIcon
									className="h-4 w-4"
									aria-hidden="true"
								/>
								Open PDF
							</a>
						</>
					) : (
						isEditing && (
							<>
								<button
									type="button"
									onClick={() => setPreviewOpen(true)}
									disabled={!content || pending}
									className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-2 text-sm font-medium text-foreground transition hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
								>
									<EyeIcon className="h-4 w-4" aria-hidden="true" />
									Preview draft
								</button>
								<button
									type="button"
									onClick={saveDraft}
									disabled={
										!canEdit ||
										!content ||
										pending ||
										conflictBlocked ||
										(!dirty && hasDraft)
									}
									aria-busy={draftMutation.isPending}
									className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-2 text-sm font-medium text-foreground transition hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
								>
									{draftMutation.isPending ? (
										<ArrowPathIcon
											className="h-4 w-4 animate-spin"
											aria-hidden="true"
										/>
									) : null}
									{draftMutation.isPending ? 'Saving draft…' : 'Save draft'}
								</button>
								<button
									type="button"
									onClick={saveRevision}
									disabled={!canEdit || !content || pending || conflictBlocked}
									aria-busy={publishMutation.isPending}
									className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
								>
									{publishMutation.isPending ? (
										<ArrowPathIcon
											className="h-4 w-4 animate-spin"
											aria-hidden="true"
										/>
									) : null}
									{publishMutation.isPending
										? 'Saving revision…'
										: 'Save revision'}
								</button>
							</>
						)
					)}
				</div>
			</header>

			{!canEdit && (
				<div className="flex items-start gap-2 rounded-lg border border-border bg-muted/50 p-3 text-sm text-foreground">
					<LockClosedIcon
						className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
						aria-hidden="true"
					/>
					You can review this quotation, but your session cannot change it.
				</div>
			)}

			{saveError && (
				<div
					ref={saveErrorRef}
					tabIndex={-1}
					role="alert"
					aria-labelledby={saveErrorTitleId}
					className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 focus:outline-none focus:ring-2 focus:ring-destructive/40"
				>
					<div className="flex items-start gap-3">
						<ExclamationCircleIcon
							className="mt-0.5 h-5 w-5 shrink-0 text-destructive"
							aria-hidden="true"
						/>
						<div className="min-w-0">
							<h3
								id={saveErrorTitleId}
								className="text-sm font-semibold text-destructive"
							>
								{errorTitle}
							</h3>
							<p className="mt-1 text-sm text-foreground">
								{saveError.message}
							</p>

							{saveError.issues.length > 0 && (
								<ul className="mt-2 space-y-1 text-sm text-foreground">
									{saveError.issues.map((issue, index) => {
										const sectionId = issue.sectionId;
										return (
											<li key={`${sectionId ?? 'general'}-${index}`}>
												{sectionId ? (
													<button
														type="button"
														onClick={() => selectSection(sectionId)}
														className="font-medium text-primary underline underline-offset-2 hover:text-primary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
													>
														{sectionTitle(sectionId)}
													</button>
												) : (
													<span className="font-medium">General</span>
												)}
												<span className="text-muted-foreground">
													{' '}
													— {issue.message}
												</span>
											</li>
										);
									})}
								</ul>
							)}

							{generalIssues.length > 0 && saveError.issues.length === 0 && (
								<ul className="mt-2 space-y-1 text-sm text-foreground">
									{generalIssues.map((issue) => (
										<li key={issue.message}>{issue.message}</li>
									))}
								</ul>
							)}

							{saveError.kind === 'conflict' && (
								<div className="mt-3">
									<button
										type="button"
										onClick={() => void reloadLatest()}
										disabled={reloadingLatest}
										className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
									>
										<ArrowPathIcon
											className={cn(
												'h-4 w-4',
												reloadingLatest && 'animate-spin'
											)}
											aria-hidden="true"
										/>
										{reloadingLatest
											? 'Loading latest…'
											: 'Load latest and discard my edits'}
									</button>
								</div>
							)}
						</div>
					</div>
				</div>
			)}

			{notice && (
				<div
					role="status"
					className="rounded-lg border border-emerald-600/30 bg-emerald-600/5 p-3 text-sm text-foreground"
				>
					{notice}
				</div>
			)}

			<div className="grid gap-5 xl:grid-cols-[268px_minmax(0,1fr)]">
				<aside className="order-2 min-w-0 xl:order-1">
					{(isEditing || viewRevision) && (
						<div className="hidden rounded-xl border border-border bg-card p-3 xl:block">
							{renderSectionNavigation()}
						</div>
					)}
					{renderRevisions()}
				</aside>

				<div className="order-1 min-w-0 rounded-xl border border-border bg-card p-5 sm:p-6 xl:order-2">
					{(isEditing || viewRevision) && (
						<div className="mb-5 xl:hidden">
							<label
								htmlFor={mobileSectionId}
								className="mb-1.5 block text-sm font-medium text-foreground"
							>
								Section
							</label>
							<select
								id={mobileSectionId}
								value={activeSectionId}
								onChange={(event) => {
									const next = issueSectionId(event.target.value);
									if (next) selectSection(next);
								}}
								className="block w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/25"
							>
								{NAV_GROUPS.map((group) => (
									<optgroup key={group.label} label={group.label}>
										{group.sections.map((section) => (
											<option key={section.id} value={section.id}>
												Section {SECTION_NUMBERS.get(section.id)}:{' '}
												{section.title}
											</option>
										))}
									</optgroup>
								))}
							</select>
						</div>
					)}
					{quotationQuery.isLoading && (
						<p className="text-sm text-muted-foreground">Loading quotation…</p>
					)}

					{quotationQuery.isError && (
						<div className="rounded-lg border border-destructive/40 bg-destructive/5 p-4">
							<p className="text-sm font-medium text-destructive">
								Could not load this quotation.
							</p>
							<p className="mt-1 text-sm text-foreground">
								{quotationQuery.error instanceof Error
									? quotationQuery.error.message
									: 'Please try again.'}
							</p>
							<button
								type="button"
								onClick={() => void quotationQuery.refetch()}
								className="mt-3 inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm font-medium text-foreground transition hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
							>
								<ArrowPathIcon className="h-4 w-4" aria-hidden="true" />
								Try again
							</button>
						</div>
					)}

					{!quotationQuery.isLoading && !quotationQuery.isError && !content && (
						<p className="text-sm text-muted-foreground">
							No quotation state is available.
						</p>
					)}

					{content && viewRevision && (
						<div>
							<div className="mb-5 flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
								<div>
									<p className="text-xs font-semibold uppercase tracking-wider text-primary">
										Read-only saved revision
									</p>
									<h3 className="mt-1 text-lg font-semibold text-foreground">
										Viewing {formatQuotationRevision(viewRevision.number)}
									</h3>
									<p className="mt-0.5 text-sm text-muted-foreground">
										Saved {formatDateTimeNumeric(viewRevision.savedAt)}. This
										revision cannot be edited.
									</p>
								</div>
								<button
									type="button"
									onClick={() => setViewRevision(null)}
									className="rounded-md border border-border px-3 py-1.5 text-sm font-medium text-foreground transition hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
								>
									Close revision
								</button>
							</div>

							<div className="mb-5 grid gap-4 rounded-lg border border-border bg-muted/30 p-4 md:grid-cols-2">
								<div className="min-w-0">
									<p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
										Project
									</p>
									<p className="mt-1 break-words text-sm text-foreground">
										{viewRevision.content.projectTitle || '—'}
									</p>
								</div>
								<div className="min-w-0">
									<p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
										Basis
									</p>
									<p className="mt-1 whitespace-pre-wrap break-words text-sm text-foreground">
										{viewRevision.content.basis || '—'}
									</p>
								</div>
							</div>

							{activeValue && (
								<QuotationSectionEditor
									section={activeSection}
									value={activeValue}
									onChange={() => undefined}
									readOnly
									issues={[]}
									generatedRow={generatedRow}
								/>
							)}

							{totals && activeValue?.applicable !== false && (
								<CalculatedSummary
									sectionId={activeSection.id}
									totals={totals}
								/>
							)}
						</div>
					)}

					{content && !viewRevision && !isEditing && (
						<div className="flex min-h-[360px] flex-col items-center justify-center px-4 py-10 text-center">
							<DocumentDuplicateIcon
								className="h-10 w-10 text-primary"
								aria-hidden="true"
							/>
							<h3 className="mt-4 text-lg font-semibold text-foreground">
								Start the next revision
							</h3>
							<p className="mt-2 max-w-md text-sm text-muted-foreground">
								The latest saved revision is{' '}
								{formatQuotationRevision(latestRevision ?? 0)}. A new revision
								copies it, then saves as the next numbered revision; the
								existing revisions stay unchanged.
							</p>
							<button
								type="button"
								onClick={() => void startNewRevision()}
								disabled={!canEdit || loadingRevision !== null}
								aria-label="New revision"
								className="mt-5 inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
							>
								<DocumentDuplicateIcon className="h-4 w-4" aria-hidden="true" />
								{loadingRevision !== null ? 'Loading…' : 'New revision'}
							</button>
							<p className="mt-2 text-xs text-muted-foreground">
								Copies {formatQuotationRevision(latestRevision ?? 0)} into a new
								draft.
							</p>
						</div>
					)}

					{content && !viewRevision && isEditing && (
						<div>
							<div className="rounded-lg border border-border bg-muted/30 p-4">
								<h3 className="text-sm font-semibold text-foreground">
									Proposal context
								</h3>
								<p className="mt-0.5 text-xs text-muted-foreground">
									Project and Basis are saved with this quotation workflow, not
									the parent proposal Save.
								</p>
								<div className="mt-4 grid gap-4 md:grid-cols-2">
									<div className="min-w-0">
										<label
											htmlFor={projectFieldId}
											className="mb-1.5 block text-sm font-medium text-foreground"
										>
											Project
										</label>
										<input
											id={projectFieldId}
											type="text"
											value={content.projectTitle}
											disabled={!canEdit}
											onChange={(event) =>
												updateContent((current) => ({
													...current,
													projectTitle: event.target.value,
												}))
											}
											className="block w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/25 disabled:cursor-not-allowed disabled:opacity-70"
										/>
									</div>
									<div className="min-w-0">
										<label
											htmlFor={basisFieldId}
											className="mb-1.5 block text-sm font-medium text-foreground"
										>
											Basis
										</label>
										<textarea
											id={basisFieldId}
											rows={2}
											value={content.basis}
											disabled={!canEdit}
											onChange={(event) =>
												updateContent((current) => ({
													...current,
													basis: event.target.value,
												}))
											}
											className="block w-full resize-y rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/25 disabled:cursor-not-allowed disabled:opacity-70"
										/>
									</div>
								</div>
							</div>

							<div className="mt-6">
								{activeValue ? (
									<>
										<QuotationSectionEditor
											section={activeSection}
											value={activeValue}
											onChange={(next) => updateSection(activeSection.id, next)}
											readOnly={!canEdit}
											issues={issuesBySection.get(activeSection.id) ?? []}
											generatedRow={generatedRow}
										/>
										{totals && activeValue?.applicable !== false && (
											<CalculatedSummary
												sectionId={activeSection.id}
												totals={totals}
											/>
										)}
									</>
								) : (
									<p className="text-sm text-muted-foreground">
										Select a section from the navigation.
									</p>
								)}
							</div>
						</div>
					)}
				</div>
			</div>

			<dialog
				ref={previewDialogRef}
				onClose={() => setPreviewOpen(false)}
				onClick={(event) => {
					if (event.target === event.currentTarget) setPreviewOpen(false);
				}}
				aria-labelledby={previewTitleId}
				className="w-[min(96vw,1100px)] max-w-none rounded-xl border border-border bg-card p-0 text-foreground shadow-2xl backdrop:bg-black/50"
			>
				<div className="flex items-start justify-between gap-3 border-b border-border px-5 py-3">
					<div>
						<h2
							id={previewTitleId}
							className="text-base font-semibold text-foreground"
						>
							Draft preview — {formatQuotationRevision(nextRevisionNumber)}
						</h2>
						<p className="mt-0.5 text-xs text-muted-foreground">
							Watermarked draft. Only saved revisions have a PDF.
						</p>
					</div>
					<button
						type="button"
						onClick={() => setPreviewOpen(false)}
						aria-label="Close draft preview"
						className="rounded-md p-1.5 text-muted-foreground transition hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
					>
						<XMarkIcon className="h-5 w-5" aria-hidden="true" />
					</button>
				</div>
				<iframe
					title={`Draft preview for ${formatQuotationRevision(
						nextRevisionNumber
					)}`}
					srcDoc={previewHtml}
					sandbox=""
					className="h-[70vh] w-full rounded-b-xl bg-white"
				/>
			</dialog>
		</div>
	);
}
