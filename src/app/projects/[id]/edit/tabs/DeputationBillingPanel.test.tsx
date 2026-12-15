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
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeputationBillingPanel, {
	type DeputationBillingPayload,
	type DeputationBillingRow,
	type DeputationReceiptPayload,
} from '@/app/projects/[id]/edit/tabs/DeputationBillingPanel';
import { apiGet, apiPost } from '@/lib/api-client';

vi.mock('@/lib/api-client', () => ({
	apiGet: vi.fn(),
	apiPost: vi.fn(),
}));

const apiGetMock = vi.mocked(apiGet);
const apiPostMock = vi.mocked(apiPost);

function pricedRow(
	overrides: Partial<DeputationBillingRow> = {}
): DeputationBillingRow {
	return {
		deployment_id: 11,
		employee_id: 901,
		name: 'Asha Rao',
		employee_code: 'EMP901',
		hours: 120,
		state: 'confirmed',
		report_id: 501,
		revision: 2,
		fingerprint: 'fp-asha',
		client_rate: 1500,
		client_amount: 180000,
		rate_effective_month: '2026-03',
		...overrides,
	};
}

function statement(
	month = '2026-04',
	overrides: Partial<DeputationBillingPayload> = {}
): DeputationBillingPayload {
	const rows = overrides.rows ?? [pricedRow()];
	return {
		month,
		rows,
		close: {
			closed: false,
			month,
			closed_by: null,
			closed_at: null,
			can_close: true,
			blockers: [],
			total_hours:
				rows.length > 0 &&
				rows.every((row) => row.hours !== null && row.state === 'confirmed')
					? rows.reduce((sum, row) => sum + (row.hours ?? 0), 0)
					: rows.length === 0
						? 0
						: null,
			total_client_amount: rows.every((row) => row.client_amount !== null)
				? rows.reduce((sum, row) => sum + (row.client_amount ?? 0), 0)
				: null,
			row_count: rows.length,
		},
		permissions: { edit_rates: true, close: false },
		...overrides,
	};
}

function receiptPayload(
	overrides: Partial<DeputationReceiptPayload> = {}
): DeputationReceiptPayload {
	return {
		month: '2026-04',
		receipt_date: null,
		reference: null,
		project_id: 42,
		recorded_by: null,
		recorded_at: null,
		permissions: { record: false },
		...overrides,
	};
}

function closedStatement(
	overrides: Partial<DeputationBillingPayload> = {}
): DeputationBillingPayload {
	return statement('2026-04', {
		close: {
			closed: true,
			month: '2026-04',
			closed_by: 77,
			closed_at: '2026-05-03T10:00:00',
			can_close: false,
			blockers: [],
			total_hours: 120,
			total_client_amount: 180000,
			row_count: 1,
		},
		permissions: { edit_rates: true, close: true },
		...overrides,
	});
}

function renderPanel({
	payload = statement(),
	receipt = receiptPayload(),
	canReadPayroll = false,
}: {
	payload?: DeputationBillingPayload;
	receipt?: DeputationReceiptPayload;
	canReadPayroll?: boolean;
} = {}) {
	apiGetMock.mockImplementation((url: string) =>
		Promise.resolve({
			success: true,
			data: String(url).includes('/deputation-receipt') ? receipt : payload,
		})
	);
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { retry: false },
		},
	});
	return render(
		<QueryClientProvider client={client}>
			<DeputationBillingPanel
				projectId={42}
				initialMonth="2026-04"
				canReadPayroll={canReadPayroll}
			/>
		</QueryClientProvider>
	);
}

function rowFor(name: string): HTMLElement {
	const row = screen.getByText(name).closest('tr');
	if (!(row instanceof HTMLElement)) {
		throw new Error(`No table row rendered for ${name}`);
	}
	return row;
}

beforeEach(() => {
	vi.clearAllMocks();
	apiPostMock.mockResolvedValue({ success: true, data: {} });
});

describe('DeputationBillingPanel', () => {
	it('shows client billing to project staff without payroll figures or a close control', async () => {
		renderPanel();

		expect(await screen.findByText('Asha Rao')).toBeInTheDocument();
		const row = rowFor('Asha Rao');
		expect(within(row).getByText('120 hours')).toBeInTheDocument();
		expect(within(row).getByText('Confirmed')).toBeInTheDocument();
		expect(within(row).getByText('₹1,80,000.00')).toBeInTheDocument();

		const rateInput = within(row).getByLabelText(
			'Client rate for Asha Rao'
		) as HTMLInputElement;
		expect(rateInput).toHaveValue(1500);
		// Unchanged rates cannot be re-saved.
		expect(
			within(row).getByRole('button', {
				name: 'Save client rate for Asha Rao',
			})
		).toBeDisabled();

		expect(screen.queryByText('Wage rate')).not.toBeInTheDocument();
		expect(screen.queryByText('Employee cost')).not.toBeInTheDocument();
		expect(screen.queryByText('Margin')).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: /Close billing/ })
		).not.toBeInTheDocument();
	});

	it('shows missing hours and rates as unavailable, blocks close, and keeps explicit zero distinct', async () => {
		renderPanel({
			payload: statement('2026-04', {
				rows: [
					pricedRow({
						deployment_id: 12,
						employee_id: 902,
						name: 'Missing Person',
						employee_code: 'EMP902',
						hours: null,
						state: 'missing',
						report_id: null,
						client_rate: null,
						client_amount: null,
						rate_effective_month: null,
					}),
					pricedRow({
						deployment_id: 13,
						employee_id: 903,
						name: 'Zero Person',
						employee_code: 'EMP903',
						hours: 0,
						report_id: 503,
						client_rate: 0,
						client_amount: 0,
						rate_effective_month: '2026-04',
					}),
				],
				close: {
					closed: false,
					month: '2026-04',
					closed_by: null,
					closed_at: null,
					can_close: false,
					blockers: [
						{
							deployment_id: 12,
							employee_id: 902,
							code: 'missing_hours',
						},
						{
							deployment_id: 12,
							employee_id: 902,
							code: 'missing_client_rate',
						},
					],
					total_hours: null,
					total_client_amount: null,
					row_count: 2,
				},
				permissions: { edit_rates: false, close: true },
			}),
		});

		expect(await screen.findByText('Missing Person')).toBeInTheDocument();

		const missingRow = rowFor('Missing Person');
		expect(within(missingRow).getByText('Missing')).toBeInTheDocument();
		expect(within(missingRow).getAllByText('Unavailable')).toHaveLength(2);
		expect(within(missingRow).queryByText('₹0.00')).not.toBeInTheDocument();

		const zeroRow = rowFor('Zero Person');
		expect(within(zeroRow).getByText('0 hours')).toBeInTheDocument();
		expect(within(zeroRow).getAllByText('₹0.00')).toHaveLength(2);

		expect(screen.getByText('Billing cannot close yet.')).toBeInTheDocument();
		expect(
			screen.getByText(/Missing Person: missing client hours/)
		).toBeInTheDocument();
		expect(
			screen.getByText(/Missing Person: missing client rate/)
		).toBeInTheDocument();
		expect(
			screen.getByRole('button', {
				name: 'Close billing for April 2026',
			})
		).toBeDisabled();

		const totalsBlocked = document.querySelectorAll(
			'[title^="Unavailable while any hours"]'
		);
		// Both aggregates are unavailable — the missing row blocks the
		// hours total as well as the amount total, never a partial sum.
		expect(totalsBlocked).toHaveLength(2);
		for (const total of totalsBlocked) {
			expect(total.textContent).toBe('Unavailable');
		}
	});

	it('saves a typed client rate including explicit zero and never submits an empty rate', async () => {
		const user = userEvent.setup();
		renderPanel({
			payload: statement('2026-04', {
				rows: [
					pricedRow({
						deployment_id: 12,
						employee_id: 902,
						name: 'Unpriced Person',
						hours: 100,
						client_rate: null,
						client_amount: null,
						rate_effective_month: null,
					}),
				],
			}),
		});

		const input = (await screen.findByLabelText(
			'Client rate for Unpriced Person'
		)) as HTMLInputElement;
		const save = screen.getByRole('button', {
			name: 'Save client rate for Unpriced Person',
		});
		expect(save).toBeDisabled();
		expect(apiPostMock).not.toHaveBeenCalled();

		await user.type(input, '0');
		expect(save).toBeEnabled();
		await user.click(save);
		await waitFor(() => expect(apiPostMock).toHaveBeenCalledTimes(1));
		expect(apiPostMock).toHaveBeenCalledWith(
			'/api/projects/42/deputation-billing?month=2026-04',
			{
				operation: 'set_rate',
				deployment_id: 12,
				effective_month: '2026-04',
				rate: '0',
			}
		);

		await user.type(input, '1250.50');
		await user.click(save);
		await waitFor(() => expect(apiPostMock).toHaveBeenCalledTimes(2));
		// A number input normalizes 1250.50 to 1250.5; that is the exact value
		// sent (contract accepts number|string, server rounds to 2dp).
		expect(apiPostMock).toHaveBeenLastCalledWith(
			'/api/projects/42/deputation-billing?month=2026-04',
			{
				operation: 'set_rate',
				deployment_id: 12,
				effective_month: '2026-04',
				rate: '1250.5',
			}
		);
	});

	it('confirms the frozen amounts in a dialog before Finance closes the month', async () => {
		const user = userEvent.setup();
		renderPanel({
			payload: statement('2026-04', {
				permissions: { edit_rates: false, close: true },
			}),
		});

		await user.click(
			await screen.findByRole('button', {
				name: 'Close billing for April 2026',
			})
		);
		const dialog = await screen.findByRole('dialog');
		expect(dialog).toHaveAccessibleName('Close billing for April 2026');
		expect(
			within(dialog).getByText(/does not create an invoice/)
		).toBeInTheDocument();
		// The frozen amount appears exactly twice: Asha's row and the total.
		expect(within(dialog).getAllByText('₹1,80,000.00')).toHaveLength(2);
		const freezeLine = within(dialog).getByText(/Total to freeze:/);
		expect(freezeLine).toHaveTextContent('₹1,80,000.00');
		expect(freezeLine).toHaveTextContent(/for 120 hours across 1 rows/);

		await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
		await waitFor(() =>
			expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
		);
		expect(apiPostMock).not.toHaveBeenCalled();

		await user.click(
			screen.getByRole('button', { name: 'Close billing for April 2026' })
		);
		const reopened = await screen.findByRole('dialog');
		await user.click(
			within(reopened).getByRole('button', { name: 'Close billing' })
		);

		await waitFor(() => expect(apiPostMock).toHaveBeenCalledTimes(1));
		expect(apiPostMock).toHaveBeenCalledWith(
			'/api/projects/42/deputation-billing?month=2026-04',
			{ operation: 'close', month: '2026-04' }
		);
		await waitFor(() =>
			expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
		);
		expect(
			await screen.findByText(/Billing closed for April 2026/)
		).toBeInTheDocument();
	});

	it('freezes a closed month: no rate entry, no close control, amounts remain', async () => {
		renderPanel({
			payload: statement('2026-04', {
				close: {
					closed: true,
					month: '2026-04',
					closed_by: 77,
					closed_at: '2026-05-03T10:00:00',
					can_close: false,
					blockers: [],
					total_hours: 120,
					total_client_amount: 180000,
					row_count: 1,
				},
				permissions: { edit_rates: true, close: true },
			}),
		});

		const banner = await screen.findByText(/Billing closed for/);
		expect(banner).toHaveTextContent('April 2026');
		expect(banner).toHaveTextContent(/are frozen/);
		expect(
			screen.queryByLabelText('Client rate for Asha Rao')
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: /Close billing/ })
		).not.toBeInTheDocument();
		expect(screen.getAllByText('₹1,80,000.00').length).toBeGreaterThan(0);
	});

	it('renders privileged figures only with payroll read and nulls as unavailable', async () => {
		const payload = statement('2026-04', {
			rows: [
				pricedRow({
					wage_rate: 900,
					employee_cost: 108000,
					margin: null,
				}),
			],
		});

		const staffView = renderPanel({ payload, canReadPayroll: false });
		await screen.findByText('Asha Rao');
		expect(screen.queryByText('Wage rate')).not.toBeInTheDocument();
		expect(screen.queryByText('₹900.00')).not.toBeInTheDocument();
		expect(screen.queryByText('₹1,08,000.00')).not.toBeInTheDocument();
		staffView.unmount();

		renderPanel({ payload, canReadPayroll: true });
		await screen.findByText('Asha Rao');
		expect(screen.getByText('Wage rate')).toBeInTheDocument();
		expect(screen.getByText('Employee cost')).toBeInTheDocument();
		expect(screen.getByText('Margin')).toBeInTheDocument();
		const row = rowFor('Asha Rao');
		expect(within(row).getByText('₹900.00')).toBeInTheDocument();
		expect(within(row).getByText('₹1,08,000.00')).toBeInTheDocument();
		expect(within(row).getByText('Unavailable')).toBeInTheDocument();
		expect(within(row).queryByText('₹0.00')).not.toBeInTheDocument();
	});

	it('fetches the selected work month when the month selector changes', async () => {
		apiGetMock.mockImplementation((url: string) => {
			const month =
				new URLSearchParams(url.split('?')[1] ?? '').get('month') ?? '2026-04';
			return Promise.resolve({
				success: true,
				data: statement(month),
			});
		});
		const client = new QueryClient({
			defaultOptions: {
				queries: { retry: false, gcTime: 0 },
				mutations: { retry: false },
			},
		});
		render(
			<QueryClientProvider client={client}>
				<DeputationBillingPanel
					projectId={42}
					initialMonth="2026-04"
					canReadPayroll={false}
				/>
			</QueryClientProvider>
		);

		await screen.findByText('Asha Rao');
		fireEvent.change(screen.getByLabelText('Billing work month'), {
			target: { value: '2026-05' },
		});

		await waitFor(() =>
			expect(
				apiGetMock.mock.calls.some(([url]) =>
					String(url).includes('month=2026-05')
				)
			).toBe(true)
		);
	});

	it('records the full client receipt as Finance and does not pay the employee', async () => {
		const user = userEvent.setup();
		renderPanel({
			payload: closedStatement(),
			receipt: receiptPayload({ permissions: { record: true } }),
		});

		expect(
			await screen.findByText(/Client receipt not recorded yet for April 2026/)
		).toBeInTheDocument();
		expect(
			screen.getByText(/recording the receipt does not pay the employee/)
		).toBeInTheDocument();
		// Full receipt only: no amount or part-payment entry exists.
		expect(
			screen.queryByLabelText(/receipt amount|amount received|partial/i)
		).not.toBeInTheDocument();

		const dateInput = screen.getByLabelText(
			'Client receipt date'
		) as HTMLInputElement;
		const referenceInput = screen.getByLabelText(
			'Client receipt reference'
		) as HTMLInputElement;
		const record = screen.getByRole('button', {
			name: 'Record client receipt',
		});
		expect(record).toBeDisabled();
		expect(apiPostMock).not.toHaveBeenCalled();

		await user.type(referenceInput, 'CHQ-123');
		expect(record).toBeDisabled();
		fireEvent.change(dateInput, { target: { value: '2026-05-12' } });
		expect(record).toBeEnabled();

		await user.click(record);
		await waitFor(() => expect(apiPostMock).toHaveBeenCalledTimes(1));
		expect(apiPostMock).toHaveBeenCalledWith(
			'/api/projects/42/deputation-receipt',
			{
				month: '2026-04',
				receipt_date: '2026-05-12',
				reference: 'CHQ-123',
			}
		);

		expect(
			await screen.findByText(/This receipt does not pay the employee/)
		).toBeInTheDocument();
		// Recording the receipt changed no billing amount.
		expect(screen.getAllByText('₹1,80,000.00').length).toBeGreaterThan(0);
	});

	it('shows the recorded receipt date and reference with no further record control', async () => {
		renderPanel({
			payload: closedStatement(),
			receipt: receiptPayload({
				receipt_date: '2026-05-10',
				reference: 'NEFT-9',
				recorded_by: 46,
				recorded_at: '2026-05-10T09:00:00',
				permissions: { record: true },
			}),
		});

		const status = await screen.findByText(
			/Client receipt recorded for April 2026/
		);
		expect(status).toBeInTheDocument();
		const time = status.querySelector('time');
		expect(time?.getAttribute('datetime')).toBe('2026-05-10');
		expect(status).toHaveTextContent('NEFT-9');
		expect(
			screen.queryByLabelText('Client receipt date')
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Record client receipt' })
		).not.toBeInTheDocument();
		expect(screen.getAllByText('₹1,80,000.00').length).toBeGreaterThan(0);
	});

	it('shows receipt status to non-Finance readers without any receipt-record control', async () => {
		renderPanel({
			payload: closedStatement(),
			receipt: receiptPayload({ permissions: { record: false } }),
		});

		expect(
			await screen.findByText(/Client receipt not recorded yet for April 2026/)
		).toBeInTheDocument();
		expect(
			screen.queryByLabelText('Client receipt date')
		).not.toBeInTheDocument();
		expect(
			screen.queryByLabelText('Client receipt reference')
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Record client receipt' })
		).not.toBeInTheDocument();
		expect(apiPostMock).not.toHaveBeenCalled();
	});

	it('offers receipt entry before billing closes, even for Finance', async () => {
		renderPanel({
			payload: statement(),
			receipt: receiptPayload({ permissions: { record: true } }),
		});

		expect(
			await screen.findByText(/Client receipt not recorded yet for April 2026/)
		).toBeInTheDocument();
		// Receipt is a separate event from billing close: entry is offered
		// on the open month with no instruction to wait for the close.
		expect(
			screen.queryByText(/after billing closes for the month/)
		).not.toBeInTheDocument();
		expect(screen.getByLabelText('Client receipt date')).toBeInTheDocument();
		expect(
			screen.getByRole('button', { name: 'Record client receipt' })
		).toBeInTheDocument();
	});
});
