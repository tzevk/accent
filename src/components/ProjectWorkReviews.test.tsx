// @vitest-environment jsdom
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ProjectWorkReviews from '@/components/ProjectWorkReviews';

const fetchMock = vi.hoisted(() => vi.fn());

interface JsonResponse {
	ok: boolean;
	status: number;
	json: () => Promise<unknown>;
}

function jsonResponse(status: number, payload: unknown): JsonResponse {
	return {
		ok: status >= 200 && status < 300,
		status,
		json: async () => payload,
	};
}

const reviewed = {
	id: 21,
	project_id: 17,
	employee_id: 9,
	month: '2026-05',
	version: 2,
	status: 'reviewed',
	note: 'Checked daily entries',
	reviewed_by: 3,
	reviewed_by_name: 'Lead User',
	reviewed_at: '2026-06-02 04:00:00',
	project_code: 'PRJ-017',
	project_name: 'Riverside Works',
};

function payload() {
	return {
		success: true,
		data: {
			month: '2026-05',
			employees: [
				{
					employee_id: 9,
					employee_code: 'E009',
					name: 'Asha Rao',
					hours: 8.5,
					review: reviewed,
				},
				{
					employee_id: 11,
					employee_code: 'E011',
					name: 'Ravi Shah',
					hours: 4,
					review: null,
				},
			],
		},
	};
}

function renderReviews() {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			mutations: { retry: false },
		},
	});
	return render(
		<QueryClientProvider client={client}>
			<form onSubmit={vi.fn()}>
				<ProjectWorkReviews projectId="17" />
			</form>
		</QueryClientProvider>
	);
}

beforeEach(() => {
	fetchMock.mockReset();
	fetchMock.mockImplementation((url: string, init?: RequestInit) => {
		if (init?.method === 'POST') {
			return Promise.resolve(
				jsonResponse(200, { success: true, data: { review: reviewed } })
			);
		}
		return Promise.resolve(jsonResponse(200, payload()));
	});
	vi.stubGlobal('fetch', fetchMock);
});

describe('ProjectWorkReviews', () => {
	it('shows the current review state and recorded hours beside the Employee', async () => {
		renderReviews();

		const section = await screen.findByRole('region', {
			name: /project lead review/i,
		});
		expect(await within(section).findByText('Reviewed')).toBeInTheDocument();
		expect(within(section).getByText(/Lead User/)).toBeInTheDocument();
		expect(
			await within(section).findByDisplayValue('Checked daily entries')
		).toBeInTheDocument();
		expect(within(section).getByText(/8\.50 h recorded/)).toBeInTheDocument();
	});

	it('marks another Employee’s work as reviewed with an optional note', async () => {
		renderReviews();

		await screen.findByText('Reviewed');
		fireEvent.change(screen.getByLabelText(/^employee/i), {
			target: { value: '11' },
		});
		expect(await screen.findByText('Not reviewed')).toBeInTheDocument();
		fireEvent.change(screen.getByLabelText(/^note/i), {
			target: { value: 'Reviewed the weekly log' },
		});
		fireEvent.click(screen.getByRole('button', { name: /mark reviewed/i }));

		await waitFor(() => expect(fetchMock).toHaveBeenCalled());
		const post = fetchMock.mock.calls.find(
			([, init]) => (init as RequestInit | undefined)?.method === 'POST'
		);
		expect(post).toBeDefined();
		expect(JSON.parse(String((post?.[1] as RequestInit).body))).toEqual({
			employee_id: 11,
			month: '2026-05',
			action: 'review',
			note: 'Reviewed the weekly log',
		});
	});

	it('withdraws a current review and reports the retained history', async () => {
		renderReviews();

		await screen.findByText('Reviewed');
		fireEvent.click(screen.getByRole('button', { name: /withdraw review/i }));

		await waitFor(() => expect(fetchMock).toHaveBeenCalled());
		const post = fetchMock.mock.calls.find(
			([, init]) => (init as RequestInit | undefined)?.method === 'POST'
		);
		expect(JSON.parse(String((post?.[1] as RequestInit).body))).toMatchObject({
			employee_id: 9,
			month: '2026-05',
			action: 'withdraw',
		});
	});

	it('exposes no pay amount, Pay Basis, or Payroll Slip field', async () => {
		renderReviews();

		const section = await screen.findByRole('region', {
			name: /project lead review/i,
		});
		expect(within(section).queryByText(/pay basis/i)).toBeNull();
		expect(within(section).queryByText(/net pay/i)).toBeNull();
		expect(within(section).queryByText(/payroll slip/i)).toBeNull();
	});
});
