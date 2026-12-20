// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeputationPayout } from './DeputationPayout';

const mocks = vi.hoisted(() => ({
	apiGet: vi.fn(),
	apiPost: vi.fn(),
}));

vi.mock('@/lib/api-client', () => ({
	apiGet: mocks.apiGet,
	apiPost: mocks.apiPost,
}));

const ELIGIBLE = [
	{ id: 44, name: 'Deepa Nair', employee_code: 'EMP009', net_pay: 9375 },
	// Confirmed zero-hour slip: eligible with no client receipt (#522).
	{ id: 45, name: 'Zero Hour', employee_code: 'EMP010', net_pay: 0 },
];
const AWAITING = [
	{ id: 46, name: 'Mira Shah', employee_code: 'EMP011', net_pay: 5000 },
];
const AWAITING_PROJECT = [
	{
		id: 47,
		name: 'Meera Nair',
		employee_code: 'EMP-002',
		net_pay: 45000,
		project_id: 60,
		project_name: 'Manpower on Deputation',
	},
	{
		id: 48,
		name: 'Rohan Kulkarni',
		employee_code: 'EMP-003',
		net_pay: 30000,
		project_id: 60,
		project_name: 'Manpower on Deputation',
	},
];

const receiptData = (record: boolean, receiptDate: string | null = null) => ({
	success: true,
	data: {
		project_id: 60,
		month: '2026-08',
		receipt_date: receiptDate,
		reference: receiptDate ? 'UTR-42' : null,
		permissions: { record },
	},
});

const payoutData = (overrides = {}) => ({
	success: true,
	data: {
		eligible: ELIGIBLE,
		awaiting_receipt: AWAITING,
		paid_count: 1,
		...overrides,
	},
});

function renderPanel(onRecorded?: () => void | Promise<unknown>) {
	const queryClient = new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			mutations: { retry: false },
		},
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<DeputationPayout month="2026-08-01" onRecorded={onRecorded} />
		</QueryClientProvider>
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.apiGet.mockResolvedValue(payoutData());
});

describe('DeputationPayout — separate payout after client receipt (#522)', () => {
	it('lists eligible (including zero-hour) and awaiting slips by name and amount, and pays nothing on load', async () => {
		renderPanel();

		expect(await screen.findByText(/Deepa Nair \(EMP009\)/)).toBeTruthy();
		// The zero-hour slip is eligible without a receipt, not held awaiting.
		expect(screen.getByText(/Zero Hour \(EMP010\)/)).toBeTruthy();
		expect(screen.getByText(/9,375/)).toBeTruthy();
		expect(screen.getByText(/Awaiting client receipt/)).toBeTruthy();
		expect(screen.getByText(/Mira Shah \(EMP011\)/)).toBeTruthy();
		expect(screen.getByText(/5,000/)).toBeTruthy();
		expect(screen.getByText(/already recorded for 1 slip/)).toBeTruthy();
		// Receipt and eligibility alone never record a payment.
		expect(mocks.apiPost).not.toHaveBeenCalled();
		expect(
			screen.getByRole('button', { name: 'Pay deputation payout' })
		).toBeTruthy();
	});

	it('requires acknowledgement, posts the exact eligible ids, and reports success only after the page refetch', async () => {
		const user = userEvent.setup();
		mocks.apiPost.mockResolvedValue({
			success: true,
			message: 'Recorded.',
			data: { updated: 2, already_paid: 0, paid_count: 3 },
		});
		// After the post, the refetched lists hold no eligible slips.
		mocks.apiGet
			.mockResolvedValueOnce(payoutData())
			.mockResolvedValue(payoutData({ eligible: [], paid_count: 3 }));
		const { promise, resolve: finishRefresh } = Promise.withResolvers<void>();
		const onRecorded = vi.fn(() => promise);
		renderPanel(onRecorded);

		await user.click(
			await screen.findByRole('button', { name: 'Pay deputation payout' })
		);
		const confirm = () =>
			screen.getByRole('button', { name: 'Record deputation payout' });
		// Unchecked acknowledgement keeps the payout unrecordable.
		expect(confirm().hasAttribute('disabled')).toBe(true);
		await user.click(confirm());
		expect(mocks.apiPost).not.toHaveBeenCalled();

		await user.click(
			screen.getByRole('checkbox', { name: /eligible for payout/ })
		);
		await user.clear(screen.getByLabelText('Payment date'));
		await user.type(screen.getByLabelText('Payment date'), '2026-09-05');
		await user.type(
			screen.getByLabelText('Payment reference (optional)'),
			'UTR123'
		);
		await user.click(confirm());

		await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledTimes(1));
		expect(mocks.apiPost).toHaveBeenCalledWith(
			'/api/payroll/runs/deputation-payout',
			{
				month: '2026-08-01',
				payment_date: '2026-09-05',
				payment_reference: 'UTR123',
				acknowledged: true,
				slip_ids: [44, 45],
			}
		);
		await waitFor(() => expect(onRecorded).toHaveBeenCalledTimes(1));
		// No stale success while the summary and lists still refetch, and
		// the busy confirm cannot send the payout a second time.
		expect(screen.queryByText(/Recorded deputation payout/)).toBeNull();
		expect(
			screen
				.getByRole('button', { name: 'Recording…' })
				.hasAttribute('disabled')
		).toBe(true);
		finishRefresh();

		expect(
			await screen.findByText(
				/Recorded deputation payout for 2 slips on 2026-09-05\./
			)
		).toBeTruthy();
		// The modal is closed and, with nothing eligible left, cannot be
		// reopened to pay the same slips twice.
		expect(
			screen.queryByRole('button', { name: 'Record deputation payout' })
		).toBeNull();
		expect(
			screen.queryByRole('button', { name: 'Pay deputation payout' })
		).toBeNull();
		expect(screen.getByText(/already recorded for 3 slips/)).toBeTruthy();
	});

	it('resets the acknowledgement when the modal is reopened', async () => {
		const user = userEvent.setup();
		renderPanel();

		await user.click(
			await screen.findByRole('button', { name: 'Pay deputation payout' })
		);
		await user.click(screen.getByRole('checkbox'));
		await user.click(screen.getByRole('button', { name: 'Cancel' }));
		await user.click(
			screen.getByRole('button', { name: 'Pay deputation payout' })
		);

		expect(
			screen
				.getByRole('button', { name: 'Record deputation payout' })
				.hasAttribute('disabled')
		).toBe(true);
		expect(mocks.apiPost).not.toHaveBeenCalled();
	});

	it('shows the server refusal, refetches the lists, and keeps the slips payable', async () => {
		const user = userEvent.setup();
		mocks.apiPost.mockRejectedValue(
			new Error('The eligible deputation slips changed. Review and try again.')
		);
		renderPanel();

		await user.click(
			await screen.findByRole('button', { name: 'Pay deputation payout' })
		);
		await user.click(screen.getByRole('checkbox'));
		await user.click(
			screen.getByRole('button', { name: 'Record deputation payout' })
		);

		expect(
			await screen.findByText(/eligible deputation slips changed/)
		).toBeTruthy();
		// The refusal refetches the lists so they cannot go stale, and the
		// optional reference key is absent when left blank.
		await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledTimes(2));
		expect(mocks.apiPost.mock.calls[0][1]).not.toHaveProperty(
			'payment_reference'
		);
		expect(screen.queryByText(/Recorded deputation payout/)).toBeNull();
		expect(
			screen.getByRole('button', { name: 'Pay deputation payout' })
		).toBeTruthy();
	});

	it('names the missing client receipt, project and Finance owner when HR cannot record it', async () => {
		mocks.apiGet.mockImplementation(async (url: string) => {
			if (String(url).includes('/deputation-receipt')) {
				return receiptData(false);
			}
			return payoutData({
				eligible: [],
				awaiting_receipt: AWAITING_PROJECT,
			});
		});

		renderPanel();

		expect(await screen.findByText('Manpower on Deputation')).toBeTruthy();
		expect(
			await screen.findByText(
				/Finance must record the full client payment receipt for Manpower on Deputation/
			)
		).toBeTruthy();
		expect(
			screen.getByText(/recording the receipt does not pay the employee/i)
		).toBeTruthy();
		expect(screen.getByText(/Meera Nair \(EMP-002\)/)).toBeTruthy();
		expect(
			screen.queryByRole('button', { name: 'Record client receipt' })
		).toBeNull();
		expect(mocks.apiPost).not.toHaveBeenCalled();
	});

	it('lets Finance record the receipt inline and then shows the separate payout action', async () => {
		const user = userEvent.setup();
		let receiptRecorded = false;
		mocks.apiGet.mockImplementation(async (url: string) => {
			if (String(url).includes('/deputation-receipt')) {
				return receiptData(true, receiptRecorded ? '2026-09-05' : null);
			}
			return receiptRecorded
				? payoutData({ eligible: AWAITING_PROJECT, awaiting_receipt: [] })
				: payoutData({
						eligible: [],
						awaiting_receipt: AWAITING_PROJECT,
					});
		});
		mocks.apiPost.mockImplementation(async () => {
			receiptRecorded = true;
			return { success: true };
		});

		renderPanel();

		expect(
			await screen.findByRole('button', { name: 'Record client receipt' })
		).toBeTruthy();
		expect(
			screen.queryByRole('button', { name: 'Pay deputation payout' })
		).toBeNull();
		const dateInput = await screen.findByLabelText('Client receipt date');
		await user.clear(dateInput);
		await user.type(dateInput, '2026-09-05');
		await user.type(
			screen.getByLabelText('Client receipt reference'),
			'UTR-42'
		);
		await user.click(
			screen.getByRole('button', { name: 'Record client receipt' })
		);

		await waitFor(() =>
			expect(mocks.apiPost).toHaveBeenCalledWith(
				'/api/projects/60/deputation-receipt',
				{
					month: '2026-08',
					receipt_date: '2026-09-05',
					reference: 'UTR-42',
				}
			)
		);
		expect(
			await screen.findByText(
				/Client receipt recorded for Manpower on Deputation on 2026-09-05/
			)
		).toBeTruthy();
		expect(
			await screen.findByRole('button', { name: 'Pay deputation payout' })
		).toBeTruthy();
		// Recording the receipt never records the employee payout.
		expect(mocks.apiPost).toHaveBeenCalledTimes(1);
	});

	it('groups one project receipt for multiple employees and pays them together', async () => {
		const user = userEvent.setup();
		let receiptRecorded = false;
		mocks.apiGet.mockImplementation(async (url: string) => {
			if (String(url).includes('/deputation-receipt')) {
				return receiptData(true, receiptRecorded ? '2026-09-05' : null);
			}
			return receiptRecorded
				? payoutData({ eligible: AWAITING_PROJECT, awaiting_receipt: [] })
				: payoutData({
						eligible: [],
						awaiting_receipt: AWAITING_PROJECT,
					});
		});
		mocks.apiPost.mockImplementation(async (url: string) => {
			if (String(url).includes('/deputation-receipt')) {
				receiptRecorded = true;
				return { success: true };
			}
			return {
				success: true,
				message: 'Recorded.',
				data: { updated: 2, already_paid: 0, paid_count: 2 },
			};
		});

		renderPanel();

		expect(await screen.findByText(/Meera Nair \(EMP-002\)/)).toBeTruthy();
		expect(screen.getByText(/Rohan Kulkarni \(EMP-003\)/)).toBeTruthy();
		expect(
			await screen.findByRole('button', { name: 'Record client receipt' })
		).toBeTruthy();
		expect(
			screen.getAllByRole('button', { name: 'Record client receipt' })
		).toHaveLength(1);
		await user.type(
			screen.getByLabelText('Client receipt reference'),
			'UTR-42'
		);
		await user.click(
			screen.getByRole('button', { name: 'Record client receipt' })
		);

		await user.click(
			await screen.findByRole('button', { name: 'Pay deputation payout' })
		);
		await user.click(
			screen.getByRole('checkbox', { name: /eligible for payout/ })
		);
		await user.click(
			screen.getByRole('button', { name: 'Record deputation payout' })
		);

		await waitFor(() =>
			expect(mocks.apiPost).toHaveBeenLastCalledWith(
				'/api/payroll/runs/deputation-payout',
				expect.objectContaining({
					acknowledged: true,
					slip_ids: [47, 48],
				})
			)
		);
	});

	it('shows the receipt refusal and keeps the payout blocked', async () => {
		const user = userEvent.setup();
		mocks.apiGet.mockImplementation(async (url: string) => {
			if (String(url).includes('/deputation-receipt')) {
				return receiptData(true);
			}
			return payoutData({
				eligible: [],
				awaiting_receipt: AWAITING_PROJECT,
			});
		});
		mocks.apiPost.mockRejectedValue(
			new Error('Only Finance can record the client payment receipt.')
		);

		renderPanel();

		await screen.findByLabelText('Client receipt reference');
		await user.type(
			screen.getByLabelText('Client receipt reference'),
			'UTR-42'
		);
		await user.click(
			screen.getByRole('button', { name: 'Record client receipt' })
		);

		expect(
			await screen.findByText(
				/Only Finance can record the client payment receipt/
			)
		).toBeTruthy();
		expect(
			screen.queryByRole('button', { name: 'Pay deputation payout' })
		).toBeNull();
		expect(screen.getByText(/Meera Nair \(EMP-002\)/)).toBeTruthy();
	});

	it('says so plainly when the month has no deputation slips', async () => {
		mocks.apiGet.mockResolvedValue(
			payoutData({ eligible: [], awaiting_receipt: [], paid_count: 0 })
		);
		renderPanel();

		expect(
			await screen.findByText(/No deputation slips for this month\./)
		).toBeTruthy();
		expect(
			screen.queryByRole('button', { name: 'Pay deputation payout' })
		).toBeNull();
	});
});
