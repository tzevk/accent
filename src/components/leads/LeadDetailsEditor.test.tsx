// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import LeadDetailsEditor from '@/components/leads/LeadDetailsEditor';
import type { LeadDetail } from '@/components/leads/types';

/**
 * The inline details editor of the Lead workspace. The suite renders the real
 * editor over the fetch boundary: the draft, the changed-fields payload, the
 * Cancel/save outcomes, and the detail stages that used to block editing.
 */

const fetchMock = vi.fn();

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

function okResponse(data: unknown = { success: true }) {
	return {
		ok: true,
		status: 200,
		json: async () => data,
	};
}

function createClient(): QueryClient {
	return new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
}

function renderEditor(
	overrides: Partial<LeadDetail> = {},
	{
		canEdit = true,
		client = createClient(),
	}: { canEdit?: boolean; client?: QueryClient } = {}
) {
	const onCancel = vi.fn();
	const onSaved = vi.fn();
	const tree = (nextLead: LeadDetail) => (
		<QueryClientProvider client={client}>
			<LeadDetailsEditor
				lead={nextLead}
				canEdit={canEdit}
				onCancel={onCancel}
				onSaved={onSaved}
			/>
		</QueryClientProvider>
	);
	const view = render(tree({ ...lead, ...overrides }));
	return {
		...view,
		client,
		onCancel,
		onSaved,
		rerenderWith(overridesNext: Partial<LeadDetail>) {
			view.rerender(tree({ ...lead, ...overridesNext }));
		},
	};
}

function putCalls(): Array<[string, RequestInit]> {
	return fetchMock.mock.calls.filter(
		(call) => (call[1] as RequestInit | undefined)?.method === 'PUT'
	) as Array<[string, RequestInit]>;
}

describe('LeadDetailsEditor', () => {
	beforeEach(() => {
		fetchMock.mockReset();
		fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
			if (init?.method === 'PUT') {
				return okResponse({});
			}
			if (url === '/api/companies') {
				return okResponse([]);
			}
			return okResponse([]);
		});
		vi.stubGlobal('fetch', fetchMock);
	});

	it('renders the ordinary Lead details without a stage or owner control', async () => {
		renderEditor();

		expect(
			screen.getByRole('heading', { name: 'Edit details' })
		).toBeInTheDocument();
		expect(screen.getByLabelText(/^Lead ID/)).toHaveValue('LEAD-007');
		expect(screen.getByLabelText(/^Company Name/)).toHaveValue('Cleo Infra');
		expect(screen.getByLabelText(/^Contact Name/)).toHaveValue('Cleo Client');
		expect(screen.getByLabelText(/^Contact Email/)).toHaveValue(
			'cleo@example.com'
		);
		expect(screen.getByLabelText(/^Inquiry Email/)).toHaveValue(
			'inquiry@example.com'
		);
		expect(screen.getByLabelText(/^Phone Number/)).toHaveValue(
			'+91 98765 43210'
		);
		expect(screen.getByLabelText(/^City/)).toHaveValue('Pune');
		expect(screen.getByLabelText(/^Designation/)).toHaveValue(
			'Procurement Head'
		);
		expect(screen.getByLabelText(/^Lead Source/)).toHaveValue('Website');
		expect(screen.getByLabelText(/^Priority/)).toHaveValue('High');
		expect(screen.getByLabelText(/^Enquiry Type/)).toHaveValue('Website');
		expect(screen.getByLabelText(/^Enquiry Date/)).toHaveValue('2026-11-18');
		expect(screen.getByLabelText(/^Next follow-up date/)).toHaveValue(
			'2026-12-01'
		);
		expect(screen.getByLabelText(/^Project Description/)).toHaveValue(
			'A plant extension for the workshop'
		);
		expect(screen.getByLabelText(/^Notes/)).toHaveValue('Original note');

		expect(screen.queryByLabelText('Lead Stage')).not.toBeInTheDocument();
		expect(
			screen.queryByRole('combobox', { name: 'Lead Stage' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('combobox', { name: /Lead Owner/i })
		).not.toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Save details' })).toBeEnabled();
		expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
	});

	it('keeps draft values when the Lead is refetched and the editor rerenders', () => {
		const { rerenderWith } = renderEditor();

		fireEvent.change(screen.getByLabelText(/^Notes/), {
			target: { value: 'Draft note that must survive a refetch' },
		});
		fireEvent.change(screen.getByLabelText(/^Contact Name/), {
			target: { value: 'Draft Contact' },
		});

		rerenderWith({
			notes: 'Server refreshed note',
			contact_name: 'Server Refreshed Contact',
			updated_at: '2026-11-21T09:00:00',
		});

		expect(screen.getByLabelText(/^Notes/)).toHaveValue(
			'Draft note that must survive a refetch'
		);
		expect(screen.getByLabelText(/^Contact Name/)).toHaveValue('Draft Contact');
	});

	it('writes nothing when the draft is cancelled', () => {
		const { onCancel, onSaved } = renderEditor();

		fireEvent.change(screen.getByLabelText(/^Company Name/), {
			target: { value: 'Company that was never saved' },
		});
		fireEvent.change(screen.getByLabelText(/^Notes/), {
			target: { value: 'Draft that was never saved' },
		});
		fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

		expect(onCancel).toHaveBeenCalledTimes(1);
		expect(onSaved).not.toHaveBeenCalled();
		expect(putCalls()).toHaveLength(0);
	});

	it('saves only the changed ordinary fields and never the stage or owner', async () => {
		const { onSaved } = renderEditor();

		fireEvent.change(screen.getByLabelText(/^Notes/), {
			target: { value: 'Changed through the inline editor' },
		});
		fireEvent.click(screen.getByRole('button', { name: 'Save details' }));

		await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
		const calls = putCalls();
		expect(calls).toHaveLength(1);
		const [url, init] = calls[0];
		expect(url).toBe('/api/leads/7');
		const body = JSON.parse(String(init.body)) as Record<string, unknown>;
		expect(body).toEqual({ notes: 'Changed through the inline editor' });
		expect(body).not.toHaveProperty('enquiry_status');
		expect(body).not.toHaveProperty('owner_user_id');
	});

	it('saves a changed next follow-up date as an ordinary field', async () => {
		const { onSaved } = renderEditor();

		fireEvent.change(screen.getByLabelText(/^Next follow-up date/), {
			target: { value: '2026-12-20' },
		});
		fireEvent.click(screen.getByRole('button', { name: 'Save details' }));

		await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
		const calls = putCalls();
		expect(calls).toHaveLength(1);
		expect(JSON.parse(String(calls[0][1].body))).toEqual({
			follow_up_date: '2026-12-20',
		});
	});

	it.each(['Disqualified', 'Converted'] as const)(
		'closes the follow-up date of a %s Lead without losing a dirty draft',
		async (stage) => {
			const { onSaved, rerenderWith } = renderEditor();
			const note = `Draft note kept while the Lead is ${stage}`;
			fireEvent.change(screen.getByLabelText(/^Notes/), {
				target: { value: note },
			});
			fireEvent.change(screen.getByLabelText(/^Next follow-up date/), {
				target: { value: '2026-12-20' },
			});

			rerenderWith({
				enquiry_status: stage,
				follow_up_date: null,
				next_action_date: null,
			});

			expect(
				screen.queryByLabelText(/^Next follow-up date/)
			).not.toBeInTheDocument();
			expect(
				screen.getByText(
					stage === 'Disqualified'
						? /This Lead is disqualified\. No new Lead Next Action is scheduled while it is closed; reopen it first\./
						: /This lead is converted\. The work continues on the linked proposal, so no new next action is scheduled here\./
				)
			).toBeVisible();
			expect(screen.getByLabelText(/^Notes/)).toHaveValue(note);

			fireEvent.click(screen.getByRole('button', { name: 'Save details' }));

			await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
			const calls = putCalls();
			expect(calls).toHaveLength(1);
			const body = JSON.parse(String(calls[0][1].body)) as Record<
				string,
				unknown
			>;
			expect(body).toEqual({ notes: note });
			expect(body).not.toHaveProperty('follow_up_date');
			expect(body).not.toHaveProperty('enquiry_status');
			expect(body).not.toHaveProperty('owner_user_id');
		}
	);

	it('refreshes an edited follow-up date when the authoritative date changes', async () => {
		const { onSaved, rerenderWith } = renderEditor();
		const note = 'Draft note preserved while the next action changes';
		fireEvent.change(screen.getByLabelText(/^Notes/), {
			target: { value: note },
		});
		fireEvent.change(screen.getByLabelText(/^Next follow-up date/), {
			target: { value: '2026-12-20' },
		});

		rerenderWith({
			follow_up_date: '2026-12-05',
			next_action_date: '2026-12-05',
			updated_at: '2026-11-21T09:00:00',
		});

		expect(screen.getByLabelText(/^Next follow-up date/)).toHaveValue(
			'2026-12-05'
		);
		expect(screen.getByLabelText(/^Notes/)).toHaveValue(note);

		fireEvent.click(screen.getByRole('button', { name: 'Save details' }));

		await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
		const calls = putCalls();
		expect(calls).toHaveLength(1);
		expect(JSON.parse(String(calls[0][1].body))).toEqual({ notes: note });
	});

	it('keeps an edited follow-up date while the authoritative date is unchanged', async () => {
		const { onSaved, rerenderWith } = renderEditor();
		const note = 'Draft note kept through the refetch';
		fireEvent.change(screen.getByLabelText(/^Notes/), {
			target: { value: note },
		});
		fireEvent.change(screen.getByLabelText(/^Next follow-up date/), {
			target: { value: '2026-12-20' },
		});

		rerenderWith({
			notes: 'Server refreshed note',
			contact_name: 'Server Refreshed Contact',
			updated_at: '2026-11-21T09:00:00',
		});

		expect(screen.getByLabelText(/^Next follow-up date/)).toHaveValue(
			'2026-12-20'
		);
		expect(screen.getByLabelText(/^Notes/)).toHaveValue(note);

		fireEvent.click(screen.getByRole('button', { name: 'Save details' }));

		await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
		const calls = putCalls();
		expect(calls).toHaveLength(1);
		expect(JSON.parse(String(calls[0][1].body))).toEqual({
			follow_up_date: '2026-12-20',
			notes: note,
		});
	});

	it('shows the latest scheduled date after a reopen, not the cancelled draft', () => {
		const { rerenderWith } = renderEditor();
		fireEvent.change(screen.getByLabelText(/^Next follow-up date/), {
			target: { value: '2026-12-20' },
		});

		rerenderWith({
			enquiry_status: 'Disqualified',
			follow_up_date: null,
			next_action_date: null,
		});
		expect(
			screen.queryByLabelText(/^Next follow-up date/)
		).not.toBeInTheDocument();

		rerenderWith({
			enquiry_status: 'Attempting Contact',
			follow_up_date: '2026-12-06',
			next_action_date: '2026-12-06',
		});
		expect(screen.getByLabelText(/^Next follow-up date/)).toHaveValue(
			'2026-12-06'
		);
	});

	it.each(['Converted', 'Disqualified'] as const)(
		'still edits ordinary details of a %s Lead',
		async (stage) => {
			const { onSaved } = renderEditor({ enquiry_status: stage });

			fireEvent.change(screen.getByLabelText(/^Notes/), {
				target: { value: `Ordinary note on a ${stage} lead` },
			});
			fireEvent.click(screen.getByRole('button', { name: 'Save details' }));

			await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
			const calls = putCalls();
			expect(calls).toHaveLength(1);
			const body = JSON.parse(String(calls[0][1].body)) as Record<
				string,
				unknown
			>;
			expect(body).toEqual({ notes: `Ordinary note on a ${stage} lead` });
			expect(body).not.toHaveProperty('enquiry_status');
		}
	);

	it('keeps the draft and announces a refused save', async () => {
		fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
			if (init?.method === 'PUT') {
				return {
					ok: false,
					status: 422,
					json: async () => ({
						success: false,
						error: 'Company name is required',
					}),
				};
			}
			return okResponse({ success: true, data: [] });
		});
		const { onSaved } = renderEditor();

		fireEvent.change(screen.getByLabelText(/^Notes/), {
			target: { value: 'Draft kept after the refusal' },
		});
		fireEvent.click(screen.getByRole('button', { name: 'Save details' }));

		const alert = await screen.findByRole('alert');
		expect(alert).toHaveTextContent('Company name is required');
		expect(alert).toHaveFocus();
		expect(screen.getByLabelText(/^Notes/)).toHaveValue(
			'Draft kept after the refusal'
		);
		expect(onSaved).not.toHaveBeenCalled();
	});

	it('disables ordinary editing without the update right', () => {
		const { onCancel } = renderEditor({}, { canEdit: false });

		expect(
			screen.getByText('You do not have permission to edit this lead.')
		).toBeVisible();
		expect(screen.getByLabelText(/^Company Name/)).toBeDisabled();
		expect(screen.getByLabelText(/^Notes/)).toBeDisabled();
		expect(screen.getByRole('button', { name: 'Save details' })).toBeDisabled();
		fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
		expect(onCancel).toHaveBeenCalledTimes(1);
		expect(putCalls()).toHaveLength(0);
	});
});
