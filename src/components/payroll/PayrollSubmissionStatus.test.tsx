// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import PayrollSubmissionStatus, {
	type PayrollSubmission,
} from '@/components/payroll/PayrollSubmissionStatus';

const submission = (
	overrides: Partial<PayrollSubmission> = {}
): PayrollSubmission => ({
	complete: false,
	eligible_count: 2,
	submitted_count: 1,
	unsubmitted_count: 1,
	submitted: [
		{
			slip_id: 1,
			employee_id: 11,
			employee_code: 'EMP011',
			name: 'Asha Rao',
			net_pay: '47799.90',
			submitted_at: '2026-09-01 10:00:00',
		},
	],
	unsubmitted: [
		{
			slip_id: 2,
			employee_id: 12,
			employee_code: 'EMP012',
			name: 'Ravi Kumar',
			net_pay: '-50.00',
			reason: 'negative_net_pay',
			reason_label: 'Net pay is negative (-50.00)',
		},
	],
	...overrides,
});

describe('PayrollSubmissionStatus (#494)', () => {
	it('names the submitted and unsubmitted people and says the run is partial', () => {
		render(<PayrollSubmissionStatus submission={submission()} />);

		expect(
			screen.getByText(/Partial — 1\.00 of 2\.00 eligible slips submitted/)
		).toBeInTheDocument();
		const submitted = screen.getByRole('list', {
			name: 'Submitted Payroll Slips',
		});
		expect(within(submitted).getByText('Asha Rao')).toBeInTheDocument();
		const unsubmitted = screen.getByRole('list', {
			name: 'Unsubmitted Payroll Slips',
		});
		expect(within(unsubmitted).getByText('Ravi Kumar')).toBeInTheDocument();
		expect(
			within(unsubmitted).getByText('Net pay is negative (-50.00)')
		).toBeInTheDocument();
	});

	it('shows a complete run only when every eligible slip is submitted', () => {
		render(
			<PayrollSubmissionStatus
				submission={submission({
					complete: true,
					submitted_count: 2,
					unsubmitted_count: 0,
					submitted: [
						...submission().submitted,
						{
							slip_id: 2,
							employee_id: 12,
							employee_code: 'EMP012',
							name: 'Ravi Kumar',
							net_pay: '31405.26',
							submitted_at: '2026-09-01 10:00:00',
						},
					],
					unsubmitted: [],
				})}
			/>
		);

		expect(
			screen.getByText(
				'Complete — every eligible employee has a submitted slip'
			)
		).toBeInTheDocument();
		expect(
			screen.getByText('Every eligible employee is submitted.')
		).toBeInTheDocument();
	});

	it('renders a stale draft reason without claiming it submitted', () => {
		render(
			<PayrollSubmissionStatus
				submission={submission({
					unsubmitted: [
						{
							slip_id: 2,
							employee_id: 12,
							employee_code: 'EMP012',
							name: 'Ravi Kumar',
							net_pay: '100.00',
							reason: 'stale_draft',
							reason_label: 'Stale draft: Salary terms changed',
							stale_reasons: [
								{ code: 'salary_terms_changed', label: 'Salary terms changed' },
							],
						},
					],
				})}
			/>
		);

		const unsubmitted = screen.getByRole('list', {
			name: 'Unsubmitted Payroll Slips',
		});
		expect(
			within(unsubmitted).getByText('Stale draft: Salary terms changed')
		).toBeInTheDocument();
		expect(
			within(unsubmitted).getByText('Salary terms changed')
		).toBeInTheDocument();
	});

	it('links a named roster blocker to the screen that fixes it', () => {
		render(
			<PayrollSubmissionStatus
				submission={submission({
					eligible_count: 1,
					unsubmitted: [
						{
							slip_id: null,
							employee_id: 12,
							employee_code: 'EMP012',
							name: 'Ravi Kumar',
							net_pay: null,
							reason: 'salary_profile_missing',
							reason_label: 'No Salary Profile covers the month',
							fix: {
								label: 'Open Salary Profile',
								href: '/admin/payroll/salary-profiles/12?date=2026-08-01',
							},
						},
					],
				})}
			/>
		);

		const unsubmitted = screen.getByRole('list', {
			name: 'Unsubmitted Payroll Slips',
		});
		expect(
			within(unsubmitted).getByText('No Salary Profile covers the month')
		).toBeInTheDocument();
		expect(
			within(unsubmitted).getByRole('link', { name: 'Open Salary Profile' })
		).toHaveAttribute(
			'href',
			'/admin/payroll/salary-profiles/12?date=2026-08-01'
		);
	});

	it('reads as not attempted before the first submit', () => {
		render(<PayrollSubmissionStatus submission={null} />);

		expect(
			screen.getByText('Submission has not been attempted for this month.')
		).toBeInTheDocument();
	});
});
