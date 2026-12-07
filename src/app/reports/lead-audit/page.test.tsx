// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useMemo, useSyncExternalStore } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
	LeadAuditConversionEvidenceSection,
	LeadAuditConversionRow,
} from '@/server/reports/lead-audit/conversion-types';

const navigationListeners = vi.hoisted(() => new Set<() => void>());

vi.mock('next/navigation', () => ({
	usePathname: () => '/reports/lead-audit',
	useSearchParams: () => {
		const search = useSyncExternalStore(
			(notify) => {
				navigationListeners.add(notify);
				return () => {
					navigationListeners.delete(notify);
				};
			},
			() => window.location.search,
			() => window.location.search
		);

		return useMemo(() => new URLSearchParams(search), [search]);
	},
}));
vi.mock('@/components/Navbar', () => ({
	default: () => <nav aria-label="Primary navigation">Navbar</nav>,
}));

vi.mock('@/utils/client-rbac', () => ({
	useSessionRBAC: () => ({
		loading: false,
		user: { id: 41, is_super_admin: false },
		can: () => true,
		RESOURCES: { REPORTS: 'reports', LEADS: 'leads' },
		PERMISSIONS: { READ: 'read', EXPORT: 'export' },
	}),
}));

import LeadAuditPage from './page';

const EVIDENCE_PATH = '/api/reports/lead-audit/conversion/evidence';
const fetchMock = vi.fn();

type OutcomeGroup =
	| 'project'
	| 'proposal_only'
	| 'proposal_rejected'
	| 'disqualified'
	| 'still_lead'
	| 'unknown';

type OutcomeRow = LeadAuditConversionRow & {
	outcome_group: OutcomeGroup;
	disqualification_reason?: string;
};

type OutcomeEvidence = Omit<LeadAuditConversionEvidenceSection, 'rows'> & {
	rows: OutcomeRow[];
};

const scope = {
	preset: 'current_month',
	from_date: '2026-11-01',
	to_date: '2026-11-30',
	date_basis: 'Lead system-entry dates',
	effective_filters: {
		owner: { value: null, label: 'All owners' },
		source: { value: null, label: 'All sources', is_unknown: false },
		stage: { value: null, label: 'All stages' },
		priority: null,
		search: '',
	},
} as const;

const meta = {
	generated_at: '2026-11-30 12:00:00',
	today: '2026-11-30',
	time_zone: {
		session: 'UTC',
		system: 'UTC',
		utc_offset: '+00:00',
		label: 'UTC',
	},
	live_data_warning: 'Current corrected records',
	date_basis: 'Lead system-entry dates',
} as const;

function row(
	overrides: Partial<OutcomeRow> &
		Pick<OutcomeRow, 'id' | 'company_name' | 'outcome_group'>
): OutcomeRow {
	return {
		lead_id: `LEAD-${overrides.id}`,
		contact_name: null,
		source: { label: 'Referral', is_unknown: false },
		stage: { value: 'Converted', label: 'Converted' },
		owner: null,
		recorded_at: '2026-11-30T09:00:00',
		enquiry_date: null,
		evidence: 'canonical_link',
		handoff_evidenced: true,
		conversion_at: null,
		in_period_handoff: false,
		downstream: { proposal_state: 'none', proposal: null },
		...overrides,
	};
}

const projectRow = row({
	id: 101,
	company_name: 'Northstar Fitout',
	outcome_group: 'project',
	downstream: {
		proposal_state: 'available',
		proposal: {
			id: 201,
			title: 'Northstar proposal',
			status: 'Approved',
			progress: 35,
			project_state: 'available',
			project: {
				id: 301,
				title: 'Northstar interior works',
				status: 'Ongoing',
				progress: 35,
			},
		},
	},
});

const rejectedRow = row({
	id: 102,
	company_name: 'Beacon Interiors',
	outcome_group: 'proposal_rejected',
	proposal_rejection_reason:
		'Budget <strong>does not cover</strong> the revised scope',
	downstream: {
		proposal_state: 'available',
		proposal: {
			id: 202,
			title: 'Beacon proposal',
			status: 'Rejected',
			progress: 100,
			project_state: 'none',
			project: null,
		},
	},
});

const disqualificationReason = 'Outside the approved service area';
const disqualifiedRow = row({
	id: 103,
	company_name: 'Cedar Systems',
	outcome_group: 'disqualified',
	disqualification_reason: disqualificationReason,
	stage: { value: 'Disqualified', label: 'Disqualified' },
	evidence: 'none',
	handoff_evidenced: false,
});

const unknownRow = row({
	id: 104,
	company_name: 'Mystery Works',
	outcome_group: 'unknown',
	source: { label: null, is_unknown: true },
	stage: { value: 'Converted', label: 'Converted' },
	evidence: 'unresolved_link',
	handoff_evidenced: false,
	downstream: { proposal_state: 'unresolved', proposal: null },
});

const restrictedRow = row({
	id: 105,
	company_name: 'Private Client',
	outcome_group: 'unknown',
	evidence: 'canonical_link',
	downstream: { proposal_state: 'restricted', proposal: null },
});

const cohortRows = [
	projectRow,
	rejectedRow,
	disqualifiedRow,
	unknownRow,
	restrictedRow,
];

const initialEvidence: OutcomeEvidence = {
	scope,
	meta,
	evidence: {
		key: 'cohort',
		label: 'Lead outcomes',
		definition: 'Current verified outcomes for the selected intake cohort.',
	},
	rows: cohortRows,
	pagination: { page: 1, limit: 25, total: 5, total_pages: 1 },
	downstream_options: { include_proposals: true, include_projects: true },
	evidence_filters: { effective: [], ignored: [] },
	disclosures: [],
};

const disqualifiedEvidence: OutcomeEvidence = {
	scope,
	meta,
	evidence: {
		key: 'cohort',
		label: 'Lead outcomes',
		definition: 'Current verified outcomes for the selected intake cohort.',
	},
	rows: [disqualifiedRow],
	pagination: { page: 1, limit: 25, total: 1, total_pages: 1 },
	downstream_options: { include_proposals: true, include_projects: true },
	evidence_filters: { effective: [], ignored: [] },
	disclosures: [],
};

function evidenceForParams(params: URLSearchParams): OutcomeEvidence {
	const parsedPage = Number(params.get('page') ?? '1');
	const page =
		Number.isSafeInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1;
	const fromDate = params.get('from_date');
	const toDate = params.get('to_date');
	const resolvedScope = {
		...scope,
		...(fromDate && toDate
			? {
					preset: 'custom' as const,
					from_date: fromDate,
					to_date: toDate,
				}
			: {}),
	};

	if (params.get('outcome_group') === 'disqualified') {
		return {
			...disqualifiedEvidence,
			scope: resolvedScope,
			pagination: { page, limit: 25, total: 1, total_pages: 1 },
		};
	}
	if (params.get('outcome_group') === 'proposal_rejected') {
		return {
			...initialEvidence,
			scope: resolvedScope,
			rows: [rejectedRow],
			pagination: { page, limit: 25, total: 26, total_pages: 2 },
		};
	}

	return {
		...initialEvidence,
		scope: resolvedScope,
		pagination: {
			page,
			limit: 25,
			total: cohortRows.length,
			total_pages: 1,
		},
	};
}

function notifyNavigation() {
	for (const listener of navigationListeners) listener();
}

function setReportUrl(params: Record<string, string> = {}) {
	const query = new URLSearchParams(params).toString();
	window.history.replaceState(
		null,
		'',
		`/reports/lead-audit${query ? `?${query}` : ''}`
	);
}

function expectSupersededDashboardAbsent() {
	expect(
		screen.queryByRole('navigation', { name: 'Lead Audit views' })
	).not.toBeInTheDocument();
	expect(
		screen.queryByRole('heading', { name: 'Lead Audit and Performance' })
	).not.toBeInTheDocument();
	expect(
		screen.queryByRole('heading', { name: 'Cohort progress and handoffs' })
	).not.toBeInTheDocument();
	expect(
		screen.queryByRole('heading', {
			name: 'Downstream context of evidenced handoffs',
		})
	).not.toBeInTheDocument();
	expect(
		screen.queryByRole('button', { name: 'Refresh the report' })
	).not.toBeInTheDocument();
	expect(
		screen.queryByRole('button', { name: /print/i })
	).not.toBeInTheDocument();
	expect(
		screen.queryByRole('button', { name: /export/i })
	).not.toBeInTheDocument();
	for (const label of [
		'Cohort Leads',
		'Evidenced handoffs',
		'Lead Cohort Conversion Rate',
		'Source conversion',
		'Current stage distribution',
	]) {
		expect(screen.queryByText(label)).not.toBeInTheDocument();
	}
}

function renderPage() {
	const client = new QueryClient({
		defaultOptions: {
			queries: {
				retry: false,
				gcTime: 0,
				refetchOnWindowFocus: false,
			},
		},
	});

	return render(
		<QueryClientProvider client={client}>
			<LeadAuditPage />
		</QueryClientProvider>
	);
}

beforeEach(() => {
	fetchMock.mockReset();
	vi.stubGlobal('fetch', fetchMock);
	setReportUrl();
	const nativePushState = window.history.pushState.bind(window.history);
	vi.spyOn(window.history, 'pushState').mockImplementation(
		(data, unused, url) => {
			nativePushState(data, unused, url);
			notifyNavigation();
		}
	);
	window.addEventListener('popstate', notifyNavigation);

	fetchMock.mockImplementation(async (input: string | URL | Request) => {
		const url = new URL(
			typeof input === 'string'
				? input
				: input instanceof URL
					? input.href
					: input.url,
			'http://localhost'
		);
		if (url.pathname !== EVIDENCE_PATH) {
			throw new Error(`Unexpected request: ${url.pathname}${url.search}`);
		}

		return {
			ok: true,
			status: 200,
			json: async () => ({
				success: true,
				data: evidenceForParams(url.searchParams),
			}),
		};
	});
});

afterEach(() => {
	window.removeEventListener('popstate', notifyNavigation);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	navigationListeners.clear();
});

describe('Lead outcomes page', () => {
	it('renders verified outcomes and applies URL filters without restoring dashboards', async () => {
		const user = userEvent.setup();
		const scrollSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
		renderPage();

		const table = await screen.findByRole('table');
		expect(screen.getByText(/^5 matching Leads/)).toBeInTheDocument();
		await waitFor(() => {
			expect(screen.getByLabelText('From')).toHaveValue(scope.from_date);
			expect(screen.getByLabelText('To')).toHaveValue(scope.to_date);
		});

		const initialRequest = new URL(
			String(fetchMock.mock.calls[0][0]),
			'http://localhost'
		);
		expect(initialRequest.pathname).toBe(EVIDENCE_PATH);
		expect(initialRequest.searchParams.get('evidence')).toBe('cohort');
		expect(initialRequest.searchParams.has('from_date')).toBe(false);
		expect(initialRequest.searchParams.has('to_date')).toBe(false);
		expect(initialRequest.searchParams.has('outcome_group')).toBe(false);

		const project = within(table).getByRole('row', {
			name: /Northstar Fitout/,
		});
		expect(within(project).getByText('Project: Ongoing')).toBeInTheDocument();

		const rejected = within(table).getByRole('row', {
			name: /Beacon Interiors/,
		});
		expect(
			within(rejected).getByText('Proposal: Rejected')
		).toBeInTheDocument();
		const rejectionReason = within(rejected).getByText(
			'Budget <strong>does not cover</strong> the revised scope'
		);
		const proposalLink = within(rejected).getByRole('link', {
			name: 'Open Proposal',
		});
		expect(rejectionReason.tagName).toBe('SPAN');
		expect(rejectionReason.querySelector('strong')).toBeNull();
		expect(proposalLink).toHaveAttribute('href', '/proposals/202');
		expect(
			rejectionReason.compareDocumentPosition(proposalLink) &
				Node.DOCUMENT_POSITION_FOLLOWING
		).toBeTruthy();

		const disqualified = within(table).getByRole('row', {
			name: /Cedar Systems/,
		});
		expect(
			within(disqualified).getByText('Lead: Disqualified')
		).toBeInTheDocument();
		expect(
			within(disqualified).getByText(disqualificationReason)
		).toBeInTheDocument();
		expect(screen.getAllByText(disqualificationReason)).toHaveLength(1);

		const unknown = within(table).getByRole('row', { name: /Mystery Works/ });
		expect(within(unknown).getByText('Unknown')).toBeInTheDocument();

		const restricted = within(table).getByRole('row', {
			name: /Private Client/,
		});
		expect(within(restricted).getByText('Restricted')).toBeInTheDocument();

		expectSupersededDashboardAbsent();

		await user.selectOptions(screen.getByLabelText('Outcome'), 'disqualified');
		await user.click(screen.getByRole('button', { name: 'Apply filters' }));

		expect(await screen.findByText(/^1 matching Lead/)).toBeInTheDocument();
		const filteredRequest = new URL(
			String(fetchMock.mock.calls.at(-1)![0]),
			'http://localhost'
		);
		expect(filteredRequest.pathname).toBe(EVIDENCE_PATH);
		expect(filteredRequest.searchParams.get('evidence')).toBe('cohort');
		expect(filteredRequest.searchParams.get('outcome_group')).toBe(
			'disqualified'
		);
		expect(filteredRequest.searchParams.has('outcomeGroup')).toBe(false);
		expect(filteredRequest.searchParams.get('from_date')).toBe(scope.from_date);
		expect(filteredRequest.searchParams.get('to_date')).toBe(scope.to_date);
		expect(filteredRequest.searchParams.get('page')).toBe('1');
		const appliedUrl = new URL(window.location.href);
		expect(appliedUrl.searchParams.get('from_date')).toBe(scope.from_date);
		expect(appliedUrl.searchParams.get('to_date')).toBe(scope.to_date);
		expect(appliedUrl.searchParams.get('outcome_group')).toBe('disqualified');
		expect(appliedUrl.searchParams.get('page')).toBe('1');
		expect(scrollSpy).not.toHaveBeenCalled();

		const filteredTable = await screen.findByRole('table');
		const filteredRow = within(filteredTable).getByRole('row', {
			name: /Cedar Systems/,
		});
		expect(
			within(filteredRow).getByText(disqualificationReason)
		).toBeInTheDocument();
		expect(
			screen.queryByRole('row', { name: /Northstar Fitout/ })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('row', { name: /Beacon Interiors/ })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('row', { name: /Private Client/ })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('row', { name: /Mystery Works/ })
		).not.toBeInTheDocument();
		expect(
			screen.queryByText(
				'Budget <strong>does not cover</strong> the revised scope'
			)
		).not.toBeInTheDocument();
		expectSupersededDashboardAbsent();
	});

	it('restores a shared date range and outcome after browser Back', async () => {
		const user = userEvent.setup();
		setReportUrl({
			from_date: '2026-05-05',
			to_date: '2026-05-25',
			outcome_group: 'proposal_rejected',
		});
		renderPage();

		await screen.findByRole('row', { name: /Beacon Interiors/ });
		expect(screen.getByLabelText('From')).toHaveValue('2026-05-05');
		expect(screen.getByLabelText('To')).toHaveValue('2026-05-25');

		await user.selectOptions(screen.getByLabelText('Outcome'), 'disqualified');
		await user.click(screen.getByRole('button', { name: 'Apply filters' }));
		await screen.findByRole('row', { name: /Cedar Systems/ });

		window.history.back();
		await screen.findByRole('row', { name: /Beacon Interiors/ });
		expect(screen.getByLabelText('From')).toHaveValue('2026-05-05');
		expect(screen.getByLabelText('To')).toHaveValue('2026-05-25');
		expect(screen.getByLabelText('Outcome')).toHaveValue('proposal_rejected');
	});
});
