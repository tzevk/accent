import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type {
	InvestigationDetail,
	InvestigationList,
} from '@/server/reports/lead-audit/investigation-types';
import InvestigateView from './investigate-view';

afterEach(() => vi.unstubAllGlobals());

it('opens a case in place and keeps the decision reason separate from outreach', async () => {
	const user = userEvent.setup();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const list: InvestigationList = {
		rows: [
			{
				kind: 'decision',
				id: 52,
				lead_id: 14,
				reference: 'L-14',
				company: 'Nashik Design',
				stage: 'Attempting Contact',
				decided_at: '2026-05-22 11:00:00',
				reopened_at: '2026-05-23 11:00:00',
			},
		],
		page: 1,
		has_more: false,
		observed_at: '2026-05-25 12:00:00',
		time_zone: 'IST (UTC+05:30)',
	};
	const detail: InvestigationDetail = {
		decision: {
			reason: 'Outside service area',
			actor: 'Asha Shah',
			from_stage: 'Connected',
			decided_at: '2026-05-22 11:00:00',
			reopened_at: '2026-05-23 11:00:00',
		},
		outreach_count: 1,
		undated_outreach: 0,
		last_contact_at: null,
		first_outreach_seconds: 3600,
		events: [
			{
				kind: 'outreach',
				id: 11,
				at: '2026-05-20 10:00:00',
				label: 'Call',
				outcome: 'No Answer',
			},
		],
	};
	vi.stubGlobal('fetch', async (input: string) => {
		const url = new URL(input, 'https://accent.test');
		return Response.json({
			success: true,
			data: url.searchParams.has('case_id') ? detail : list,
		});
	});
	const { unmount } = render(
		<QueryClientProvider client={client}>
			<InvestigateView
				appliedQuery={{}}
				mode="decisions"
				onModeChange={() => {}}
			/>
		</QueryClientProvider>
	);
	const lead = await screen.findByText('Nashik Design');
	const summary = lead.closest('summary');
	if (!summary) throw new Error('The Lead has no disclosure control');
	expect(screen.queryByText('Outside service area')).not.toBeInTheDocument();
	await user.click(summary);
	expect(await screen.findByText('Outside service area')).toBeVisible();
	expect(
		within(screen.getByRole('region', { name: 'Recorded decision' })).getByText(
			'Asha Shah'
		)
	).toBeVisible();
	const signals = screen.getByRole('region', {
		name: 'Recorded signals before the decision',
	});
	expect(within(signals).getByText('No Answer')).toBeVisible();
	expect(
		within(signals).queryByText('Outside service area')
	).not.toBeInTheDocument();
	expect(
		screen.getByRole('link', { name: 'Open Lead timeline' })
	).toHaveAttribute('href', '/leads/14');
	unmount();
	client.clear();
});
