// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MonthlyPayrollPreview } from './MonthlyPayrollPreview';

const mocks = vi.hoisted(() => ({ apiGet: vi.fn() }));

vi.mock('@/lib/api-client', () => ({ apiGet: mocks.apiGet }));

const readyPreview = {
	month: '2026-02-01',
	status: 'ready',
	blockers: [],
	pay_basis: 'monthly',
	monthly_earnings_full: 31500,
	monthly_earnings_prorated: 12750,
	components: [
		{
			code: 'basic',
			label: 'Basic',
			full_amount: 20000,
			depends_on_payment_days: true,
			prorated_amount: 7500,
		},
		{
			code: 'hra',
			label: 'HRA',
			full_amount: 10000,
			depends_on_payment_days: true,
			prorated_amount: 3750,
		},
		{
			code: 'transport',
			label: 'Transport',
			full_amount: 1500,
			depends_on_payment_days: false,
			prorated_amount: 1500,
		},
	],
	employment: {
		start: '2026-02-16',
		end: null,
		clip_start: '2026-02-16',
		clip_end: '2026-02-28',
	},
	days_in_month: 28,
	calendar_payable_days: 10.5,
	total_working_days: 23,
	employed_working_days: 12,
	payable_days: 9.5,
	paid_leave_days: 1,
	unpaid_leave_days: 1.5,
	absent_days: 1,
	half_days: 1,
	missing_attendance_days: [],
	worked_non_working_days: 0,
	project_minutes_known: 720,
	overtime: { minutes: 120, included_in_monthly_earnings: false },
};

const coveragePreview = {
	...readyPreview,
	coverage: {
		basis: 'calendar_days',
		covered_days: 14,
		days_in_month: 28,
		cover_start: '2026-02-15',
		cover_end: '2026-02-28',
	},
	components: [
		{
			code: 'monthly_earnings',
			label: 'Monthly earnings',
			full_amount: 31500,
			depends_on_payment_days: true,
			prorated_amount: 15750,
		},
	],
	monthly_earnings_prorated: 15750,
	payable_days: 14,
};

const members = [
	{ employee_id: 11, employee_code: 'EMP-1', name: 'Asha Rao' },
	{ employee_id: 12, employee_code: 'EMP-2', name: 'Kabir Shah' },
];

function renderPreview() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<MonthlyPayrollPreview month="2026-02-01" members={members} />
		</QueryClientProvider>
	);
}

describe('MonthlyPayrollPreview', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.apiGet.mockResolvedValue({ success: true, data: readyPreview });
	});

	it('explains payable days and prorated components for the chosen employee', async () => {
		renderPreview();

		expect(
			await screen.findByRole('heading', {
				name: 'Salary before overtime and deductions',
			})
		).toBeTruthy();
		expect(mocks.apiGet).toHaveBeenCalledWith('/api/payroll/monthly-preview', {
			employee_id: 11,
			month: '2026-02-01',
		});
		expect(await screen.findByText('9.5')).toBeTruthy();
		expect(screen.getByText('Basic')).toBeTruthy();
		expect(screen.getByText('Paid days (calendar)')).toBeTruthy();
		expect(screen.getByText('10.5')).toBeTruthy();
		expect(
			within(screen.getByText('Basic').closest('tr')!).getByText(
				/Full amount × 10.5 paid days ÷ 28 days in month/
			)
		).toBeTruthy();
		expect(screen.getByText('HRA')).toBeTruthy();
		expect(screen.getByText(/12,750/)).toBeTruthy();
		expect(screen.getByText(/120 minutes/)).toBeTruthy();
		expect(screen.getByText(/not included/i)).toBeTruthy();
		expect(screen.getByText('Project time')).toBeTruthy();
		expect(screen.getByText('12 hours')).toBeTruthy();
		const halfDays = screen.getByText('Half days').closest('div');
		expect(halfDays).not.toBeNull();
		expect(within(halfDays as HTMLElement).getByText('1')).toBeTruthy();
	});

	it('explains office Contract pay by calendar coverage, not payable days (#518)', async () => {
		mocks.apiGet.mockResolvedValue({ success: true, data: coveragePreview });
		renderPreview();

		expect(await screen.findByText('Covered calendar days')).toBeTruthy();
		expect(screen.getByText('Calendar days in month')).toBeTruthy();
		expect(screen.getByText('2026-02-15 to 2026-02-28')).toBeTruthy();
		expect(
			screen.getByText(/Full amount × 14 calendar days ÷ 28 days in month/)
		).toBeTruthy();
		expect(screen.queryByText('Payable days')).toBeNull();
		expect(screen.queryByText(/payable days ÷ 23 working days/)).toBeNull();
		expect(
			screen.getByText(/not included in office Contract monthly pay/i)
		).toBeTruthy();
		expect(
			within(screen.getByText('Total').closest('tr')!).getByText(/15,750/)
		).toBeTruthy();
	});

	it('fetches the preview for the employee picked in the selector', async () => {
		renderPreview();
		await screen.findByText('9.5');

		await userEvent.selectOptions(screen.getByLabelText('Employee'), '12');

		await waitFor(() =>
			expect(mocks.apiGet).toHaveBeenCalledWith(
				'/api/payroll/monthly-preview',
				{ employee_id: 12, month: '2026-02-01' }
			)
		);
	});

	it('shows blockers with their corrective action and no priced total', async () => {
		mocks.apiGet.mockResolvedValue({
			success: true,
			data: {
				...readyPreview,
				status: 'blocked',
				payable_days: null,
				monthly_earnings_prorated: null,
				missing_attendance_days: ['2026-02-16'],
				blockers: [
					{
						code: 'missing_attendance',
						message: 'No attendance record for 2026-02-16',
						action:
							'Record attendance for the missing days, then reload the preview.',
					},
				],
			},
		});
		renderPreview();

		expect(
			await screen.findByText('No attendance record for 2026-02-16')
		).toBeTruthy();
		expect(
			screen.getByText(/Record attendance for the missing days/)
		).toBeTruthy();
		expect(screen.getByText('Not available')).toBeTruthy();
		expect(screen.queryByText(/13,891/)).toBeNull();
	});

	it('states that there is nothing to preview when the roster has no members', () => {
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={queryClient}>
				<MonthlyPayrollPreview month="2026-02-01" members={[]} />
			</QueryClientProvider>
		);

		expect(screen.getByText(/No employees in this month/)).toBeTruthy();
		expect(mocks.apiGet).not.toHaveBeenCalled();
	});
});
