// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentLeaveYear } from '@/lib/leave-year';
import LeaveAllowancesPage from './page';

vi.mock('@/components/Navbar', () => ({ default: () => null }));
vi.mock('@/components/AccessGuard', () => ({
	default: ({ children }: { children: React.ReactNode }) => children,
}));

const year = currentLeaveYear();
const fetchMock = vi.fn();

function sent(method: string) {
	const call = fetchMock.mock.calls.find(
		([, init]) => (init as RequestInit | undefined)?.method === method
	);
	return call ? JSON.parse(String((call[1] as RequestInit).body)) : undefined;
}

beforeEach(() => {
	fetchMock.mockReset();
	fetchMock.mockImplementation(async () =>
		Response.json({
			success: true,
			data: {
				year,
				paid_default: 21,
				employees: [
					{
						employee_id: 3,
						employee_code: 'ATS003',
						employee_name: 'Asha Rao',
						paid: { total: 21, used: 4, remaining: 17 },
						earned: { total: 0, used: 0, remaining: 0 },
					},
				],
			},
		})
	);
	vi.stubGlobal('fetch', fetchMock);
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<LeaveAllowancesPage />
		</QueryClientProvider>
	);
});

afterEach(() => vi.unstubAllGlobals());

describe('Leave Allowances page', () => {
	it('gives an employee Earned Leave without changing their Paid Leave', async () => {
		const user = userEvent.setup();
		await user.click(
			await screen.findByRole('button', { name: 'Edit leave for Asha Rao' })
		);
		const dialog = await screen.findByRole('dialog');
		const earned = within(dialog).getByLabelText(/Earned Leave/);
		await user.clear(earned);
		await user.type(earned, '2.5');
		await user.click(within(dialog).getByRole('button', { name: 'Save' }));

		await waitFor(() =>
			expect(sent('PUT')).toEqual({
				employee_id: 3,
				year,
				paid_days: 21,
				earned_days: 2.5,
			})
		);
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	});

	it('changes the yearly Paid Leave total', async () => {
		const user = userEvent.setup();
		const total = await screen.findByLabelText(/Paid Leave per year/);
		const save = screen.getByRole('button', { name: 'Save yearly total' });
		expect(save).toBeDisabled();
		await user.clear(total);
		await user.type(total, '24');
		await user.click(save);

		await waitFor(() => expect(sent('PATCH')).toEqual({ paid_days: 24 }));
	});
});
