// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PayrollIncomeTaxEvidence } from './PayrollIncomeTaxEvidence';

const mocks = vi.hoisted(() => ({ apiGet: vi.fn(), apiPost: vi.fn() }));

vi.mock('@/lib/api-client', () => ({
	apiGet: mocks.apiGet,
	apiPost: mocks.apiPost,
}));

const evidence = {
	employee_id: 11,
	month: '2026-10',
	tax_period_start: '2026-04-01',
	evidence_engaged: true,
	opening: {
		tax_slab_name: null,
		opening_taxable_earnings: 960000,
		opening_tax_deducted: null,
		other_incomes: 0,
		tds_exempt: false,
		opening_through_month: '2026-09-01',
		note: null,
		recorded_by: 7,
	},
	opening_taxable_earnings: { state: 'explicit', amount: 960000 },
	opening_tax_deducted: { state: 'missing' },
	other_incomes: { state: 'explicit', amount: 0 },
	tax_slab_name: null,
	prior_slips: [],
	missing_history_months: ['2026-08'],
	unavailable: false,
	slabs: [
		{ name: 'New Tax Regime: 2024-2025', effective_from: '2024-04-01' },
		{ name: 'New Tax Regime: 2025-2026', effective_from: '2025-04-01' },
	],
};

const members = [
	{ employee_id: 11, employee_code: 'EMP-1', name: 'Asha Rao' },
	{ employee_id: 12, employee_code: 'EMP-2', name: 'Kabir Shah' },
];

function renderPanel() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<PayrollIncomeTaxEvidence month="2026-10-01" members={members} />
		</QueryClientProvider>
	);
}

describe('PayrollIncomeTaxEvidence', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.apiGet.mockResolvedValue({ success: true, data: evidence });
		mocks.apiPost.mockResolvedValue({ success: true, data: evidence });
	});

	it('shows the tax period, resolved figures and missing history', async () => {
		renderPanel();

		expect(await screen.findByText('Income tax evidence')).toBeTruthy();
		expect(mocks.apiGet).toHaveBeenCalledWith(
			'/api/payroll/income-tax-evidence',
			{ employee_id: 11, month: '2026-10-01' }
		);
		expect(await screen.findByText('2026-04-01')).toBeTruthy();
		expect(screen.getByText(/Missing/)).toBeTruthy();
		expect(screen.getByText(/2026-08/)).toBeTruthy();
		// Stored opening figures prefill the form; blank stays blank.
		expect(
			(screen.getByLabelText('Opening taxable earnings') as HTMLInputElement)
				.value
		).toBe('960000');
		expect(
			(screen.getByLabelText('Opening tax deducted') as HTMLInputElement).value
		).toBe('');
	});

	it('saves explicit figures, preserving explicit zero', async () => {
		renderPanel();
		await screen.findByText('2026-04-01');

		await userEvent.type(
			screen.getByLabelText('Opening tax deducted'),
			'62000'
		);
		await userEvent.click(
			screen.getByRole('button', { name: 'Save income tax evidence' })
		);

		await waitFor(() =>
			expect(mocks.apiPost).toHaveBeenCalledWith(
				'/api/payroll/income-tax-evidence',
				expect.objectContaining({
					employee_id: 11,
					month: '2026-10-01',
					// Typed strings are sent verbatim for Decimal parsing.
					opening_taxable_earnings: '960000',
					opening_tax_deducted: '62000',
					other_incomes: '0',
					opening_through_month: '2026-09-01',
				})
			)
		);
		expect(await screen.findByText(/Income tax evidence saved/)).toBeTruthy();
	});
});
