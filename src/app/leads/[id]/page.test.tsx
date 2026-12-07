// @vitest-environment jsdom
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { LeadDetail } from '@/components/leads/types';

/**
 * The canonical Lead workspace. The page renders the real stage control and
 * the real inline editor; only navigation, the application shell, RBAC, and
 * the HTTP boundary are mocked. The suite proves that one route owns the
 * details and the stage, that a query entry opens the editor on it, and that
 * Cancel/Save return to the ordinary workspace with focus on the same button.
 */

const navStore = vi.hoisted(() => {
	let path = '/leads/7';
	return {
		get: () => path,
		set: (url: string) => {
			path = url;
		},
		reset: (nextPath = '/leads/7') => {
			path = nextPath;
		},
	};
});

vi.mock('next/navigation', () => ({
	useRouter: () => ({
		push: (url: string) => navStore.set(url),
		replace: (url: string) => navStore.set(url),
		back: vi.fn(),
		prefetch: vi.fn(),
	}),
}));

vi.mock('@/components/Navbar', () => ({
	default: () => <nav aria-label="Primary navigation">Navbar</nav>,
}));

vi.mock('@/utils/client-rbac', () => ({
	useSessionRBAC: () => ({
		loading: false,
		user: { id: 41, is_super_admin: false },
		can: () => true,
	}),
}));

import LeadDetails from '@/app/leads/[id]/page';

const fetchMock = vi.fn();
let queryClient: QueryClient;
let serverLead: LeadDetail;

const lead: LeadDetail = {
	id: 7,
	lead_id: 'LEAD-007',
	company_name: 'Cleo Infra',
	contact_name: 'Cleo Client',
	contact_email: 'cleo@example.com',
	phone: '+91 98765 43210',
	city: 'Pune',
	project_description: 'A plant extension for the workshop',
	enquiry_type: 'Website',
	enquiry_status: 'Nurture',
	owner_user_id: 3,
	owner_name: 'Ada Owner',
	legacy_review_required: false,
	legacy_stage: null,
	legacy_owner_name: null,
	canonical_proposal_id: null,
	follow_up_date: '2026-12-01',
	last_contact_at: null,
	latest_activity_at: null,
	latest_activity_outcome: null,
	next_action_date: '2026-12-01',
	next_action_type: 'Call',
	activity_count: 0,
	canonical_proposal_status: null,
	canonical_proposal_progress: null,
	enquiry_date: '2026-11-18',
	priority: 'High',
	lead_source: 'Website',
	created_at: '2026-11-18T09:00:00',
	updated_at: '2026-11-20T09:00:00',
	designation: 'Procurement Head',
	inquiry_email: 'inquiry@example.com',
	cc_emails: null,
	notes: 'Original note',
	duplicate_candidates: [],
	ownership_history: [],
	review: {
		open_items: [],
		resolutions: [],
		linked_proposals: [],
		canonical_proposal_id: null,
		proposal_link_conflict: false,
		unknown_facts: {
			stage_entry_date: 'unknown',
			original_author: 'unknown',
			original_outcome: 'unknown',
		},
	},
	proposal_progress: { state: 'none', proposal: null },
};

function ok(data: unknown) {
	return {
		ok: true,
		status: 200,
		json: async () => ({ success: true, data }),
	};
}

/**
 * Render the real page. `use()` suspends on its first attempt, and React can
 * discard that uncommitted render, so the promises must be created once here:
 * promises created inside the component would be recreated on every retry and
 * suspend forever. Awaiting `act` lets the fulfilled promises settle and the
 * page commit before a test starts asserting.
 */
async function renderWorkspace(path = '/leads/7'): Promise<void> {
	navStore.reset(path);
	const search = new URL(path, 'http://localhost').searchParams;
	const params = Promise.resolve({ id: '7' });
	const searchParams = Promise.resolve(Object.fromEntries(search));

	await act(async () => {
		render(
			<QueryClientProvider client={queryClient}>
				<LeadDetails params={params} searchParams={searchParams} />
			</QueryClientProvider>
		);
		await Promise.all([params, searchParams]);
	});
}

function methodOf(call: unknown[]): string {
	const init = call[1] as RequestInit | undefined;
	return init?.method ?? 'GET';
}

beforeEach(() => {
	navStore.reset();
	serverLead = { ...lead };
	fetchMock.mockReset();
	queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
		if (init?.method === 'POST' && url === '/api/leads/7/stage') {
			const body = JSON.parse(String(init.body)) as Record<string, unknown>;
			if (body.action === 'Disqualify') {
				serverLead = {
					...serverLead,
					enquiry_status: 'Disqualified',
					follow_up_date: null,
					next_action_date: null,
					next_action_type: null,
				};
			}
			return ok({
				stage: serverLead.enquiry_status,
				next_action_date: serverLead.next_action_date,
				owner_user_id: serverLead.owner_user_id,
			});
		}
		if (init?.method === 'PUT' && url === '/api/leads/7') {
			const body = JSON.parse(String(init.body)) as Partial<LeadDetail>;
			serverLead = { ...serverLead, ...body };
			return ok(serverLead);
		}
		if (url === '/api/leads/7') return ok(serverLead);
		if (url === '/api/leads/7/timeline') return ok({ entries: [] });
		if (url === '/api/leads/owners') {
			return ok([{ id: 3, full_name: 'Ada Owner' }]);
		}
		if (url === '/api/companies') return ok([]);
		return ok({});
	});
	vi.stubGlobal('fetch', fetchMock);
});

describe('Lead detail workspace', () => {
	it('opens Edit details on the same workspace with one Lead Stage control', async () => {
		const user = userEvent.setup();
		await renderWorkspace();

		await screen.findByRole('heading', { name: 'Cleo Infra' });
		expect(
			screen.getAllByRole('combobox', { name: 'Lead Stage' })
		).toHaveLength(1);
		expect(
			screen.queryByRole('heading', { name: 'Edit details' })
		).not.toBeInTheDocument();

		await user.click(screen.getByRole('button', { name: 'Edit details' }));

		expect(
			await screen.findByRole('heading', { name: 'Edit details' })
		).toBeVisible();
		expect(navStore.get()).toBe('/leads/7?edit=details');
		expect(screen.getByRole('heading', { name: 'Cleo Infra' })).toBeVisible();
		expect(
			screen.getAllByRole('combobox', { name: 'Lead Stage' })
		).toHaveLength(1);
		expect(screen.getByRole('combobox', { name: 'Lead Stage' })).toBeEnabled();
		expect(
			screen.queryByText(
				'Save or cancel your details changes before changing the Lead Stage.'
			)
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Edit details' })
		).not.toBeInTheDocument();
	});

	it('opens the details editor directly from ?edit=details', async () => {
		await renderWorkspace('/leads/7?edit=details');

		expect(
			await screen.findByRole('heading', { name: 'Edit details' })
		).toBeVisible();
		expect(
			screen.getAllByRole('combobox', { name: 'Lead Stage' })
		).toHaveLength(1);
		expect(screen.getByRole('combobox', { name: 'Lead Stage' })).toBeEnabled();
		expect(screen.getByRole('button', { name: 'Save details' })).toBeVisible();
	});

	it('changes the Lead Stage while a dirty details draft stays open', async () => {
		const user = userEvent.setup();
		await renderWorkspace('/leads/7?edit=details');

		await screen.findByRole('heading', { name: 'Edit details' });
		const editor = screen.getByRole('form', { name: 'Edit details' });
		const notes = within(editor).getByLabelText(/^Notes/);
		const draftNote = 'Draft note kept while the Lead is disqualified';
		await user.clear(notes);
		await user.type(notes, draftNote);
		fireEvent.change(within(editor).getByLabelText(/^Next follow-up date/), {
			target: { value: '2026-12-20' },
		});

		const stage = screen.getByRole('combobox', { name: 'Lead Stage' });
		expect(stage).toBeEnabled();
		await user.selectOptions(stage, 'Disqualified');
		expect(
			await screen.findByText(
				'Outstanding Lead Next Actions will be cancelled.'
			)
		).toBeVisible();
		await user.type(
			screen.getByLabelText('Reason'),
			'Budget deferred to the next financial year'
		);
		await user.click(screen.getByRole('button', { name: 'Save Lead Stage' }));

		await waitFor(() => expect(stage).toHaveValue('Disqualified'));
		expect(stage).toBeEnabled();
		expect(
			screen.getByRole('option', { name: 'Attempting Contact' })
		).toBeInTheDocument();
		await waitFor(() =>
			expect(
				within(editor).queryByLabelText(/^Next follow-up date/)
			).not.toBeInTheDocument()
		);
		expect(notes).toBeInTheDocument();
		expect(notes).toHaveValue(draftNote);
		expect(within(editor).getByLabelText(/^Contact Name/)).toHaveValue(
			'Cleo Client'
		);

		const stagePost = fetchMock.mock.calls.find(
			(call) => methodOf(call) === 'POST'
		) as [string, RequestInit];
		expect(stagePost[0]).toBe('/api/leads/7/stage');
		expect(JSON.parse(String(stagePost[1].body))).toEqual({
			action: 'Disqualify',
			reason: 'Budget deferred to the next financial year',
		});

		await user.click(screen.getByRole('button', { name: 'Save details' }));
		await waitFor(() => expect(navStore.get()).toBe('/leads/7'));
		expect(await screen.findByText('Lead details saved.')).toBeVisible();

		const puts = fetchMock.mock.calls.filter(
			(call) => methodOf(call) === 'PUT'
		) as Array<[string, RequestInit]>;
		expect(puts).toHaveLength(1);
		expect(puts[0][0]).toBe('/api/leads/7');
		const body = JSON.parse(String(puts[0][1].body)) as Record<string, unknown>;
		expect(body).toEqual({ notes: draftNote });
		expect(body).not.toHaveProperty('enquiry_status');
		expect(body).not.toHaveProperty('owner_user_id');
		expect(body).not.toHaveProperty('follow_up_date');
	});

	it('cancels without a write, removes the query, and returns focus', async () => {
		const user = userEvent.setup();
		await renderWorkspace('/leads/7?edit=details');

		await screen.findByRole('heading', { name: 'Edit details' });
		const editor = screen.getByRole('form', { name: 'Edit details' });
		const notes = within(editor).getByLabelText(/^Notes/);
		await user.clear(notes);
		await user.type(notes, 'A draft that must not be saved');
		await user.click(screen.getByRole('button', { name: 'Cancel' }));

		await waitFor(() => expect(navStore.get()).toBe('/leads/7'));
		const editButton = await screen.findByRole('button', {
			name: 'Edit details',
		});
		await waitFor(() => expect(editButton).toHaveFocus());
		expect(
			screen.queryByRole('heading', { name: 'Edit details' })
		).not.toBeInTheDocument();
		expect(screen.getByRole('combobox', { name: 'Lead Stage' })).toBeEnabled();
		expect(
			fetchMock.mock.calls.filter((call) => methodOf(call) === 'PUT')
		).toHaveLength(0);
	});

	it('saves the draft, closes the editor, and returns focus with a notice', async () => {
		const user = userEvent.setup();
		await renderWorkspace('/leads/7?edit=details');

		await screen.findByRole('heading', { name: 'Edit details' });
		const editor = screen.getByRole('form', { name: 'Edit details' });
		const notes = within(editor).getByLabelText(/^Notes/);
		await user.clear(notes);
		await user.type(notes, 'A note saved on the same workspace');
		await user.click(screen.getByRole('button', { name: 'Save details' }));

		await waitFor(() => expect(navStore.get()).toBe('/leads/7'));
		const editButton = await screen.findByRole('button', {
			name: 'Edit details',
		});
		await waitFor(() => expect(editButton).toHaveFocus());
		expect(await screen.findByText('Lead details saved.')).toBeVisible();
		const puts = fetchMock.mock.calls.filter(
			(call) => methodOf(call) === 'PUT'
		) as Array<[string, RequestInit]>;
		expect(puts).toHaveLength(1);
		expect(puts[0][0]).toBe('/api/leads/7');
		expect(JSON.parse(String(puts[0][1].body))).toEqual({
			notes: 'A note saved on the same workspace',
		});
	});

	it('keeps the stage choices out of the details editor', async () => {
		await renderWorkspace('/leads/7?edit=details');

		await screen.findByRole('heading', { name: 'Edit details' });
		const stagePanel = screen
			.getByRole('combobox', { name: 'Lead Stage' })
			.closest('#lead-stage');
		expect(stagePanel).not.toBeNull();
		const editor = screen.getByRole('form', { name: 'Edit details' });
		expect(
			within(editor).queryByRole('combobox', {
				name: 'Lead Stage',
			})
		).not.toBeInTheDocument();
	});
});
