import type { ComponentProps } from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import LeadLifecycleActions from '@/components/leads/LeadLifecycleActions';
import { LEAD_LIFECYCLE_MESSAGES } from '@/lib/lead-lifecycle';
import type { LeadStage } from '@/lib/lead-stages';

/**
 * The one Lead Stage control of the Lead workspace. The suite proves the
 * visible choice, the progressive disclosure of what a decision needs, the
 * explicit request each choice makes, and that a refusal keeps the draft.
 * The write itself is proven over real HTTP and MariaDB by the integration and
 * browser suites.
 */

const fetchMock = vi.fn();

const lead: ComponentProps<typeof LeadLifecycleActions>['lead'] = {
	id: 7,
	enquiry_status: 'New',
	owner_user_id: 3,
	owner_name: 'Ada Owner',
	next_action_date: null,
	contact_name: 'Cleo Client',
	contact_email: 'cleo@example.com',
	inquiry_email: null,
	cc_emails: null,
	phone: null,
	project_description: 'A plant extension for the workshop',
};

const owners = [
	{ id: 3, full_name: 'Ada Owner' },
	{ id: 4, full_name: 'Ben Owner' },
];

function okStage(
	stage: LeadStage,
	nextActionDate: string | null = null,
	ownerUserId: number | null = 3
) {
	return {
		ok: true,
		status: 200,
		json: async () => ({
			success: true,
			data: {
				stage,
				next_action_date: nextActionDate,
				owner_user_id: ownerUserId,
			},
		}),
	};
}

function okLeadUpdate() {
	return {
		ok: true,
		status: 200,
		json: async () => ({ success: true, data: {} }),
	};
}

function renderPanel(
	overrides: Partial<typeof lead> = {},
	{
		canDecide = true,
		canAssign = false,
		disabled = false,
	}: { canDecide?: boolean; canAssign?: boolean; disabled?: boolean } = {}
): void {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<LeadLifecycleActions
				lead={{ ...lead, ...overrides }}
				owners={owners}
				canDecide={canDecide}
				canAssign={canAssign}
				disabled={disabled}
			/>
		</QueryClientProvider>
	);
}

function refusal(message: string): void {
	fetchMock.mockResolvedValue({
		ok: false,
		status: 422,
		json: async () => ({ success: false, error: message, code: 'refused' }),
	});
}

function stageSelect(): HTMLElement {
	return screen.getByRole('combobox', { name: 'Lead Stage' });
}

function saveStage(): HTMLElement {
	return screen.getByRole('button', { name: 'Save Lead Stage' });
}

describe('LeadLifecycleActions', () => {
	beforeEach(() => {
		fetchMock.mockReset();
		vi.stubGlobal('fetch', fetchMock);
	});

	it('offers one Lead Stage control with the current stage selected', () => {
		renderPanel();

		expect(stageSelect()).toHaveValue('New');
		expect(
			screen.getByRole('option', { name: 'Qualified' })
		).toBeInTheDocument();
		expect(screen.getByRole('option', { name: 'Nurture' })).toBeInTheDocument();
		expect(
			screen.getByRole('option', { name: 'Disqualified' })
		).toBeInTheDocument();
		expect(
			screen.queryByRole('option', { name: 'Converted' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Save Lead Stage' })
		).not.toBeInTheDocument();
		fireEvent.change(stageSelect(), { target: { value: 'Qualified' } });
		expect(saveStage()).toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Disqualify' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Qualify' })
		).not.toBeInTheDocument();
	});

	it('discloses the reason and the cancellation warning of a disqualification', () => {
		renderPanel({ enquiry_status: 'Nurture', next_action_date: '2026-12-01' });

		fireEvent.change(stageSelect(), { target: { value: 'Disqualified' } });

		expect(screen.getByLabelText('Reason')).toBeInTheDocument();
		expect(
			screen.getByText('Outstanding Lead Next Actions will be cancelled.', {
				exact: true,
			})
		).toBeInTheDocument();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('discards a pending disqualification and returns focus without a request', () => {
		renderPanel({ enquiry_status: 'Nurture', next_action_date: '2026-12-01' });

		fireEvent.change(stageSelect(), { target: { value: 'Disqualified' } });
		fireEvent.change(screen.getByLabelText('Reason'), {
			target: { value: 'Budget was withdrawn' },
		});
		fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

		expect(fetchMock).not.toHaveBeenCalled();
		expect(stageSelect()).toHaveValue('Nurture');
		expect(stageSelect()).toHaveFocus();
		expect(screen.queryByLabelText('Reason')).not.toBeInTheDocument();
	});

	it('asks for a reason before a disqualification and sends nothing', () => {
		renderPanel({ enquiry_status: 'Nurture', next_action_date: '2026-12-01' });

		fireEvent.change(stageSelect(), { target: { value: 'Disqualified' } });
		fireEvent.click(saveStage());

		expect(
			screen.getByText(LEAD_LIFECYCLE_MESSAGES.reason_required)
		).toBeInTheDocument();
		expect(screen.getByLabelText('Reason')).toHaveAttribute(
			'aria-invalid',
			'true'
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('sends a disqualification as the reasoned stage decision only', async () => {
		fetchMock.mockResolvedValue(okStage('Disqualified', null, 3));
		renderPanel({ enquiry_status: 'Nurture', next_action_date: '2026-12-01' });

		fireEvent.change(stageSelect(), { target: { value: 'Disqualified' } });
		fireEvent.change(screen.getByLabelText('Reason'), {
			target: { value: '  Budget was withdrawn  ' },
		});
		fireEvent.click(saveStage());

		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('/api/leads/7/stage');
		expect(init.method).toBe('POST');
		expect(JSON.parse(String(init.body))).toEqual({
			action: 'Disqualify',
			reason: 'Budget was withdrawn',
		});
	});

	it('keeps the reason and the choice when the decision is refused', async () => {
		refusal(LEAD_LIFECYCLE_MESSAGES.reason_too_long);
		renderPanel({ enquiry_status: 'Nurture', next_action_date: '2026-12-01' });

		fireEvent.change(stageSelect(), { target: { value: 'Disqualified' } });
		fireEvent.change(screen.getByLabelText('Reason'), {
			target: { value: 'A reason that is too long for the record' },
		});
		fireEvent.click(saveStage());

		await waitFor(() => {
			expect(
				screen.getByText(LEAD_LIFECYCLE_MESSAGES.reason_too_long)
			).toBeInTheDocument();
		});
		expect(screen.getByLabelText('Reason')).toHaveValue(
			'A reason that is too long for the record'
		);
		expect(stageSelect()).toHaveValue('Disqualified');
	});

	it('uses the permitted existing owner but omits it without the assign right', async () => {
		fetchMock.mockResolvedValue(okStage('Qualified', '2026-12-05', 3));
		renderPanel({ owner_user_id: 3 }, { canAssign: false, canDecide: true });

		fireEvent.change(stageSelect(), { target: { value: 'Qualified' } });
		expect(
			screen.getByText('Cleo Client', { exact: true })
		).toBeInTheDocument();
		expect(screen.getByText('cleo@example.com')).toBeInTheDocument();
		expect(
			screen.getByText('A plant extension for the workshop')
		).toBeInTheDocument();
		fireEvent.change(screen.getByLabelText('Next action date'), {
			target: { value: '2026-12-05' },
		});
		fireEvent.click(saveStage());

		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('/api/leads/7/stage');
		expect(JSON.parse(String(init.body))).toEqual({
			action: 'Qualify',
			next_action: { scheduled_for: '2026-12-05' },
		});
		expect(String(init.body)).not.toContain('owner_user_id');
	});

	it('keeps the dated next action of the Lead on an active decision', async () => {
		fetchMock.mockResolvedValue(okStage('Qualified', '2026-12-01', 3));
		renderPanel(
			{
				enquiry_status: 'Nurture',
				next_action_date: '2026-12-01',
			},
			{ canAssign: false }
		);

		fireEvent.change(stageSelect(), { target: { value: 'Qualified' } });

		expect(screen.queryByLabelText('Next action date')).not.toBeInTheDocument();
		expect(screen.getByText(/Next action:/)).toBeInTheDocument();
		fireEvent.click(saveStage());

		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('/api/leads/7/stage');
		expect(JSON.parse(String(init.body))).toEqual({ action: 'Qualify' });
	});

	it('shows an actionable blocker when no owner can be assigned', () => {
		renderPanel(
			{ owner_user_id: null, owner_name: null },
			{ canAssign: false }
		);

		fireEvent.change(stageSelect(), { target: { value: 'Qualified' } });

		expect(screen.getByRole('alert')).toHaveTextContent(
			'This stage needs an active Lead owner. Assign a Lead Owner before saving. Nothing is sent until you do.'
		);
		expect(saveStage()).toBeEnabled();
		fireEvent.click(saveStage());

		expect(fetchMock).not.toHaveBeenCalled();
		const assignLink = screen.getByRole('link', {
			name: 'Assign a Lead Owner',
		});
		expect(assignLink).toHaveAttribute('href', '#lead-owner');
		expect(assignLink).toHaveFocus();
	});

	it('reopens a disqualified Lead with a reason and a dated next action', async () => {
		fetchMock.mockResolvedValue(okStage('Attempting Contact', '2026-12-06', 3));
		renderPanel(
			{ enquiry_status: 'Disqualified', owner_user_id: 3 },
			{ canAssign: false }
		);

		expect(stageSelect()).toHaveValue('Disqualified');
		expect(screen.getByRole('option', { name: 'Disqualified' })).toBeVisible();
		expect(
			screen.queryByRole('option', { name: 'Converted' })
		).not.toBeInTheDocument();
		fireEvent.change(stageSelect(), {
			target: { value: 'Attempting Contact' },
		});

		expect(screen.getByLabelText('Reason')).toBeInTheDocument();
		expect(screen.getByLabelText('Next action date')).toBeInTheDocument();
		fireEvent.click(saveStage());

		expect(
			screen.getByText(LEAD_LIFECYCLE_MESSAGES.reason_required)
		).toBeInTheDocument();
		expect(
			screen.getByText(LEAD_LIFECYCLE_MESSAGES.next_action_invalid)
		).toBeInTheDocument();
		expect(fetchMock).not.toHaveBeenCalled();

		fireEvent.change(screen.getByLabelText('Reason'), {
			target: { value: 'The client returned with a new budget' },
		});
		fireEvent.change(screen.getByLabelText('Next action date'), {
			target: { value: '2026-12-06' },
		});
		fireEvent.click(saveStage());

		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('/api/leads/7/stage');
		expect(init.method).toBe('POST');
		expect(JSON.parse(String(init.body))).toEqual({
			action: 'Reopen',
			reason: 'The client returned with a new budget',
			next_action: { scheduled_for: '2026-12-06' },
		});
		expect(String(init.body)).not.toContain('owner_user_id');
	});

	it('saves an ordinary active stage with the dated next action through the Lead update', async () => {
		fetchMock.mockResolvedValue(okLeadUpdate());
		renderPanel(
			{ enquiry_status: 'Nurture', next_action_date: null },
			{ canAssign: false }
		);

		fireEvent.change(stageSelect(), { target: { value: 'Connected' } });
		fireEvent.change(screen.getByLabelText('Next action date'), {
			target: { value: '2026-12-07' },
		});
		fireEvent.click(saveStage());

		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('/api/leads/7');
		expect(init.method).toBe('PUT');
		expect(JSON.parse(String(init.body))).toEqual({
			enquiry_status: 'Connected',
			follow_up_date: '2026-12-07',
		});
		expect(String(init.body)).not.toContain('owner_user_id');
	});

	it.each(['Connected', 'Attempting Contact'] as const)(
		'asks a New Lead for the date but not a description of an ordinary %s stage',
		async (targetStage) => {
			fetchMock.mockResolvedValue(okLeadUpdate());
			renderPanel(
				{ enquiry_status: 'New', next_action_date: null },
				{ canAssign: false }
			);

			fireEvent.change(stageSelect(), { target: { value: targetStage } });

			expect(screen.getByLabelText('Next action date')).toBeInTheDocument();
			expect(
				screen.queryByLabelText('Next action description')
			).not.toBeInTheDocument();

			fireEvent.change(screen.getByLabelText('Next action date'), {
				target: { value: '2026-12-08' },
			});
			fireEvent.click(saveStage());

			await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
			const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
			expect(url).toBe('/api/leads/7');
			expect(init.method).toBe('PUT');
			expect(JSON.parse(String(init.body))).toEqual({
				enquiry_status: targetStage,
				follow_up_date: '2026-12-08',
			});
		}
	);

	it('offers the next action description of an explicit decision and sends the authored text', async () => {
		fetchMock.mockResolvedValue(okStage('Qualified', '2026-12-09', 3));
		renderPanel(
			{ enquiry_status: 'Nurture', next_action_date: null },
			{ canAssign: false }
		);

		fireEvent.change(stageSelect(), { target: { value: 'Qualified' } });

		expect(screen.getByLabelText('Next action date')).toBeInTheDocument();
		fireEvent.change(screen.getByLabelText('Next action date'), {
			target: { value: '2026-12-09' },
		});
		fireEvent.change(screen.getByLabelText('Next action description'), {
			target: { value: '  Call back about the revised quote  ' },
		});
		fireEvent.click(saveStage());

		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('/api/leads/7/stage');
		expect(init.method).toBe('POST');
		expect(JSON.parse(String(init.body))).toEqual({
			action: 'Qualify',
			next_action: {
				scheduled_for: '2026-12-09',
				next_action: 'Call back about the revised quote',
			},
		});
	});

	it('saves an ordinary New stage without a date or an owner', async () => {
		fetchMock.mockResolvedValue(okLeadUpdate());
		renderPanel(
			{ enquiry_status: 'Nurture', next_action_date: '2026-12-01' },
			{ canAssign: false }
		);

		fireEvent.change(stageSelect(), { target: { value: 'New' } });
		fireEvent.click(saveStage());

		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('/api/leads/7');
		expect(init.method).toBe('PUT');
		expect(JSON.parse(String(init.body))).toEqual({
			enquiry_status: 'New',
		});
	});

	it('attaches a qualification refusal to the fact it belongs to', async () => {
		refusal(LEAD_LIFECYCLE_MESSAGES.contact_name_required);
		renderPanel({ contact_name: null, owner_user_id: 3 }, { canAssign: false });

		fireEvent.change(stageSelect(), { target: { value: 'Qualified' } });
		fireEvent.change(screen.getByLabelText('Next action date'), {
			target: { value: '2026-12-05' },
		});
		fireEvent.click(saveStage());

		await waitFor(() => {
			expect(
				screen.getByText(LEAD_LIFECYCLE_MESSAGES.contact_name_required)
			).toBeInTheDocument();
		});
	});

	it('shows a request refusal that belongs to no single field', async () => {
		refusal('The Lead stage could not be saved.');
		renderPanel({ enquiry_status: 'Nurture', next_action_date: '2026-12-01' });

		fireEvent.change(stageSelect(), { target: { value: 'Qualified' } });
		fireEvent.click(saveStage());

		await waitFor(() => {
			expect(
				screen.getByText('The Lead stage could not be saved.')
			).toBeInTheDocument();
		});
	});

	it('makes the stage form read-only while details are being edited', () => {
		renderPanel({}, { disabled: true });

		expect(stageSelect()).toBeDisabled();
		expect(saveStage()).toBeDisabled();
		expect(
			screen.getByText(
				'Save or cancel your details changes before changing the Lead Stage.',
				{ exact: true }
			)
		).toBeInTheDocument();
	});

	it('keeps a converted Lead on its Proposal handoff', () => {
		renderPanel({ enquiry_status: 'Converted' });

		const stage = screen.getByRole('combobox', { name: 'Lead Stage' });
		expect(stage).toBeDisabled();
		expect(stage).toHaveValue('Converted');
		expect(
			screen.queryByRole('button', { name: 'Save Lead Stage' })
		).not.toBeInTheDocument();
		expect(screen.getByText(/Proposal handoff/i)).toBeInTheDocument();
	});

	it('points an unresolved stage at its legacy review', () => {
		renderPanel({ enquiry_status: null });

		const stage = screen.getByRole('combobox', { name: 'Lead Stage' });
		expect(stage).toBeDisabled();
		expect(stage).toHaveValue('');
		expect(
			screen.queryByRole('button', { name: 'Save Lead Stage' })
		).not.toBeInTheDocument();
		expect(screen.getByText(/Legacy review/i)).toBeInTheDocument();
	});

	it('keeps the stage read-only without the Lead update right', () => {
		renderPanel({}, { canDecide: false });

		const stage = screen.getByRole('combobox', { name: 'Lead Stage' });
		expect(stage).toBeDisabled();
		expect(stage).toHaveValue('New');
		expect(
			screen.queryByRole('button', { name: 'Save Lead Stage' })
		).not.toBeInTheDocument();
		expect(
			screen.getByText(/can read the Lead Stage but not change it/i)
		).toBeInTheDocument();
	});
});
