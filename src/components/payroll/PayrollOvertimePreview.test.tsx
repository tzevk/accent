// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PayrollOvertimePreview } from './PayrollOvertimePreview';

const apiGet = vi.hoisted(() => vi.fn());

vi.mock('@/lib/api-client', () => ({
	apiGet,
}));

const members = [
	{ employee_id: 9, employee_code: 'EMP009', name: 'Asha Rao' },
	{ employee_id: 10, employee_code: 'EMP010', name: 'Dev Patel' },
];

function monthlyPreview() {
	return {
		success: true,
		data: {
			month: '2026-03',
			employee: { id: 9, employee_id: 'EMP009', name: 'Asha Rao' },
			pay_basis: 'monthly',
			pay_terms: {
				pay_basis: 'monthly',
				monthly_earnings: 40000,
				hourly_wage: null,
				overtime_rate: 300,
				legacy: false,
				complete: true,
				missing_fields: [],
				conflicting_fields: [],
			},
			split_minutes_per_day: 480,
			ready: true,
			time_ready: true,
			days: [
				{
					date: '2026-03-02',
					source: 'project',
					minutes: 600,
					regular_minutes: 480,
					overtime_minutes: 120,
					candidate_minutes: null,
					candidate_regular_minutes: null,
					candidate_overtime_minutes: null,
					needs_review: false,
					blocker: null,
					projects: [],
					regular_hours: 8,
					overtime_hours: 2,
					regular_amount: null,
					overtime_amount: 600,
					candidate_regular_amount: null,
					candidate_overtime_amount: null,
					total_amount: null,
				},
			],
			totals: {
				payable_minutes: 600,
				regular_minutes: 480,
				overtime_minutes: 120,
				known_minutes: 600,
				candidate_overtime_minutes: 0,
				payable_hours: 10,
				regular_hours: 8,
				overtime_hours: 2,
				regular_amount: null,
				overtime_amount: 600,
				total_amount: null,
			},
			blockers: [],
		},
	};
}

describe('PayrollOvertimePreview', () => {
	beforeEach(() => {
		apiGet.mockReset();
		apiGet.mockResolvedValue(monthlyPreview());
	});

	it('shows the daily split and ₹600 overtime for a 10h monthly day', async () => {
		render(
			<PayrollOvertimePreview month="2026-03" members={members} />
		);

		expect(apiGet).toHaveBeenCalledWith('/api/payroll/overtime-preview', {
			employee_id: 9,
			month: '2026-03',
		});
		expect(await screen.findByText(/Asha Rao/)).toBeInTheDocument();
		expect(screen.getByText(/Monthly earnings/)).toBeInTheDocument();
		expect(screen.getAllByText('8h 00m').length).toBeGreaterThan(0);
		expect(screen.getAllByText('2h 00m').length).toBeGreaterThan(0);
		expect(screen.getAllByText(/600\.00/).length).toBeGreaterThan(0);
		expect(screen.getByText(/2026-03-02/)).toBeInTheDocument();
	});

	it('shows regular pay next to overtime pay for hourly staff', async () => {
		apiGet.mockResolvedValue({
			success: true,
			data: {
				...monthlyPreview().data,
				pay_basis: 'hourly',
				pay_terms: {
					...monthlyPreview().data.pay_terms,
					pay_basis: 'hourly',
					monthly_earnings: null,
					hourly_wage: 200,
				},
				days: [
					{
						...monthlyPreview().data.days[0],
						regular_amount: 1600,
						total_amount: 2200,
					},
				],
				totals: {
					...monthlyPreview().data.totals,
					regular_amount: 1600,
					total_amount: 2200,
				},
			},
		});
		render(
			<PayrollOvertimePreview month="2026-03-01" members={members} />
		);

		expect(await screen.findByText(/Hourly wage/)).toBeInTheDocument();
		expect(screen.getAllByText(/1,600\.00/).length).toBeGreaterThan(0);
		expect(screen.getAllByText(/600\.00/).length).toBeGreaterThan(0);
		// The agreed hourly wage is named next to the overtime rate.
		expect(screen.getByText(/Hourly wage ₹200\.00\/hour/)).toBeInTheDocument();
		expect(
			screen.getByText(/Overtime rate ₹300\.00\/hour/)
		).toBeInTheDocument();
		// Per-day regular pay column and the combined hourly total.
		expect(
			screen.getByRole('columnheader', { name: 'Regular pay' })
		).toBeInTheDocument();
		expect(screen.getByText('Total hourly pay')).toBeInTheDocument();
		expect(screen.getAllByText(/2,200\.00/).length).toBeGreaterThan(0);
		// Month prop is normalized before the API call.
		expect(apiGet).toHaveBeenCalledWith('/api/payroll/overtime-preview', {
			employee_id: 9,
			month: '2026-03',
		});
	});

	it('flags unreviewed fallback time and a missing overtime rate by name', async () => {
		apiGet.mockResolvedValue({
			success: true,
			data: {
				...monthlyPreview().data,
				ready: false,
				time_ready: false,
				pay_terms: {
					...monthlyPreview().data.pay_terms,
					overtime_rate: null,
					complete: false,
				},
				days: [
					{
						date: '2026-03-02',
						source: 'attendance_fallback',
						minutes: null,
						regular_minutes: null,
						overtime_minutes: null,
						candidate_minutes: 570,
						candidate_regular_minutes: 480,
						candidate_overtime_minutes: 90,
						needs_review: true,
						blocker: {
							code: 'fallback_unconfirmed',
							message:
								'2026-03-02: attendance fallback time needs HR confirmation before it can be priced',
						},
						projects: [],
						regular_amount: null,
						overtime_amount: null,
						candidate_overtime_amount: null,
					},
				],
				totals: {
					payable_minutes: null,
					regular_minutes: null,
					overtime_minutes: null,
					known_minutes: 0,
					candidate_overtime_minutes: 90,
					regular_amount: null,
					overtime_amount: null,
				},
				blockers: [
					{
						code: 'fallback_unconfirmed',
						date: '2026-03-02',
						message:
							'2026-03-02: attendance fallback time needs HR confirmation before it can be priced',
						action:
							'Confirm the fallback minutes or a genuine zero in Payroll Time Review',
					},
					{
						code: 'overtime_rate_missing',
						date: null,
						message:
							'Overtime exists but no Overtime rate is recorded, so overtime cannot be priced',
						action: 'Record the agreed full Overtime rate on the Salary Profile',
					},
				],
			},
		});
		render(
			<PayrollOvertimePreview month="2026-03" members={members} />
		);

		expect(
			await screen.findByText(/attendance fallback time needs HR confirmation/)
		).toBeInTheDocument();
		expect(
			screen.getByText(/no Overtime rate is recorded/)
		).toBeInTheDocument();
		expect(screen.getByText(/Needs review/)).toBeInTheDocument();
		expect(screen.getByText(/Overtime rate missing/)).toBeInTheDocument();
	});

	it('shows candidate regular pay for review but no priced hourly total while unresolved', async () => {
		apiGet.mockResolvedValue({
			success: true,
			data: {
				...monthlyPreview().data,
				pay_basis: 'hourly',
				ready: false,
				time_ready: false,
				pay_terms: {
					...monthlyPreview().data.pay_terms,
					pay_basis: 'hourly',
					monthly_earnings: null,
					hourly_wage: 200,
				},
				days: [
					{
						date: '2026-03-02',
						source: 'attendance_fallback',
						minutes: null,
						regular_minutes: null,
						overtime_minutes: null,
						regular_hours: null,
						overtime_hours: null,
						candidate_minutes: 600,
						candidate_regular_minutes: 480,
						candidate_overtime_minutes: 120,
						needs_review: true,
						blocker: {
							code: 'fallback_unconfirmed',
							message:
								'2026-03-02: attendance fallback time needs HR confirmation before it can be priced',
						},
						projects: [],
						regular_amount: null,
						overtime_amount: null,
						candidate_regular_amount: 1600,
						candidate_overtime_amount: 600,
						total_amount: null,
					},
				],
				totals: {
					payable_minutes: null,
					regular_minutes: null,
					overtime_minutes: null,
					known_minutes: 0,
					candidate_overtime_minutes: 120,
					payable_hours: null,
					regular_hours: null,
					overtime_hours: null,
					regular_amount: null,
					overtime_amount: null,
					total_amount: null,
				},
				blockers: [],
			},
		});
		render(
			<PayrollOvertimePreview month="2026-03" members={members} />
		);

		expect(await screen.findByText(/Hourly wage/)).toBeInTheDocument();
		// Candidate amounts are labelled unreviewed, never settled pay.
		expect(screen.getAllByText(/1,600\.00 \(unreviewed\)/).length).toBeGreaterThan(0);
		expect(screen.getAllByText(/600\.00 \(unreviewed\)/).length).toBeGreaterThan(0);
		expect(screen.getByText(/Total hourly pay/)).toBeInTheDocument();
		expect(screen.getAllByText('Not priced').length).toBeGreaterThan(0);
	});

	it('refetches when the employee selection changes', async () => {
		render(
			<PayrollOvertimePreview month="2026-03" members={members} />
		);
		await screen.findByText(/Asha Rao/);

		fireEvent.change(
			screen.getByLabelText('Employee for overtime preview'),
			{ target: { value: '10' } }
		);

		expect(await screen.findByText(/Asha Rao/)).toBeInTheDocument();
		expect(apiGet).toHaveBeenLastCalledWith(
			'/api/payroll/overtime-preview',
			{ employee_id: 10, month: '2026-03' }
		);
	});

	it('previews the first employee once the roster arrives', async () => {
		const { rerender } = render(
			<PayrollOvertimePreview month="2026-03" members={[]} />
		);
		expect(apiGet).not.toHaveBeenCalled();

		rerender(<PayrollOvertimePreview month="2026-03" members={members} />);

		expect(await screen.findByText(/Asha Rao/)).toBeInTheDocument();
		expect(apiGet).toHaveBeenCalledWith('/api/payroll/overtime-preview', {
			employee_id: 9,
			month: '2026-03',
		});
	});

	it('states there is nothing to preview when no employees are expected', () => {
		render(<PayrollOvertimePreview month="2026-03" members={[]} />);
		expect(
			screen.getByText(/no overtime to preview/i)
		).toBeInTheDocument();
		expect(apiGet).not.toHaveBeenCalled();
	});
});
