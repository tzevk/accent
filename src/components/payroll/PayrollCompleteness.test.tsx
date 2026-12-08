// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/link', () => ({
	default: ({
		href,
		children,
		...rest
	}: {
		href: string;
		children: React.ReactNode;
	}) => (
		<a href={href} {...rest}>
			{children}
		</a>
	),
}));

import PayrollCompleteness, {
	type PayrollReadiness,
	type PayrollReadinessPerson,
} from '@/components/payroll/PayrollCompleteness';

const person = (
	employeeId: number,
	code: string,
	name: string,
	overrides: Partial<PayrollReadinessPerson> = {}
): PayrollReadinessPerson => ({
	employee_id: employeeId,
	employee_code: code,
	name,
	employee_type: 'Payroll',
	salary_type: 'monthly',
	employment_start: '2026-01-01',
	employment_end: null,
	profile_date: '2026-08-01',
	has_slip: true,
	state: 'ready',
	reason: null,
	reason_label: null,
	detail: null,
	fix: null,
	...overrides,
});

const readiness = (
	overrides: Partial<PayrollReadiness> = {}
): PayrollReadiness => ({
	basis: 'live',
	eligible_count: 0,
	ready_count: 0,
	slip_count: 0,
	missing_slip_count: 0,
	missing_profile_count: 0,
	ambiguous_salary_count: 0,
	unpriced_salary_count: 0,
	employment_issue_count: 0,
	unexpected_slip_count: 0,
	excluded_count: 0,
	people: [],
	slips_outside_roster: [],
	can_finalize: false,
	...overrides,
});

const countFor = (label: string) => {
	const term = screen.getByText(label).parentElement;
	if (!term) throw new Error(`No count rendered for ${label}`);
	return within(term);
};

describe('Payroll completeness review (issue #488)', () => {
	it('marks a ready roster as ready for final review', () => {
		render(
			<PayrollCompleteness
				error={false}
				readiness={readiness({
					eligible_count: 2,
					ready_count: 2,
					slip_count: 2,
					can_finalize: true,
					people: [
						person(11, 'EMP011', 'Asha Rao'),
						person(12, 'EMP012', 'Ravi Kumar'),
					],
				})}
			/>
		);

		expect(
			screen.getByRole('heading', { name: 'Payroll completeness' })
		).toBeInTheDocument();
		expect(countFor('Ready employees').getByText('2.00')).toBeInTheDocument();
		expect(
			countFor('Ambiguous agreements').getByText('0.00')
		).toBeInTheDocument();
		expect(
			countFor('Unpriced agreements').getByText('0.00')
		).toBeInTheDocument();

		const people = screen.getByRole('list', { name: 'Expected employees' });
		expect(within(people).getByText('Asha Rao')).toBeInTheDocument();
		expect(within(people).getByText('Ravi Kumar')).toBeInTheDocument();
		expect(within(people).getAllByText('Ready')).toHaveLength(2);
		expect(within(people).queryByText('Excluded')).not.toBeInTheDocument();
		expect(
			screen.queryByText(/resolve missing profiles/i)
		).not.toBeInTheDocument();
		expect(
			screen.getByText(/every eligible employee has a covering salary profile/i)
		).toBeInTheDocument();
	});

	it('names every excluded employee with a reason and the screen that fixes it', () => {
		render(
			<PayrollCompleteness
				error={false}
				readiness={readiness({
					eligible_count: 2,
					ready_count: 1,
					slip_count: 1,
					missing_slip_count: 1,
					missing_profile_count: 1,
					ambiguous_salary_count: 1,
					unpriced_salary_count: 1,
					employment_issue_count: 1,
					excluded_count: 1,
					can_finalize: false,
					people: [
						person(11, 'EMP011', 'Asha Rao'),
						person(12, 'EMP012', 'Ravi Kumar', {
							has_slip: false,
							state: 'excluded',
							reason: 'salary_profile_missing',
							reason_label: 'No Salary Profile covers the month',
							fix: {
								label: 'Open Salary Profile',
								href: '/admin/payroll/salary-profiles/12?date=2026-08-01',
							},
						}),
						person(13, 'EMP013', 'Meera Nair', {
							has_slip: false,
							state: 'excluded',
							reason: 'salary_profile_ambiguous',
							reason_label: 'Overlapping Salary Profiles need review',
							detail: 'Covering agreement ids 21, 22',
							fix: {
								label: 'Open Salary Profile',
								href: '/admin/payroll/salary-profiles/13?date=2026-08-01',
							},
						}),
						person(14, 'EMP014', 'Kiran Shah', {
							has_slip: false,
							state: 'excluded',
							reason: 'salary_ctc_invalid',
							reason_label: 'The Salary Profile monthly CTC is invalid',
							fix: {
								label: 'Open Salary Profile',
								href: '/admin/payroll/salary-profiles/14?date=2026-08-01',
							},
						}),
						person(15, 'EMP015', 'Dates To Fix', {
							has_slip: false,
							state: 'excluded',
							reason: 'employment_dates_invalid',
							reason_label: 'Employment dates are invalid',
							fix: { label: 'Open employee details', href: '/employees' },
						}),
						person(16, 'EMP016', 'No Slip Yet', {
							has_slip: false,
							state: 'excluded',
							reason: 'missing_slip',
							reason_label: 'No Payroll Slip for the month',
							fix: {
								label: 'Generate slips on this run',
								href: '/admin/payroll#payroll-run-actions',
							},
						}),
						person(40, 'EMP040', 'Left Before Month', {
							has_slip: false,
							state: 'excluded',
							reason: 'not_employed_in_month',
							reason_label: 'Employment ended 2026-07-20 (before 2026-08-01)',
							fix: { label: 'Open employee details', href: '/employees' },
						}),
					],
				})}
			/>
		);

		expect(
			countFor('Ambiguous agreements').getByText('1.00')
		).toBeInTheDocument();
		expect(
			countFor('Unpriced agreements').getByText('1.00')
		).toBeInTheDocument();
		expect(countFor('Missing slips').getByText('1.00')).toBeInTheDocument();
		expect(
			countFor('Not employed this month').getByText('1.00')
		).toBeInTheDocument();

		const people = screen.getByRole('list', { name: 'Expected employees' });
		expect(within(people).getAllByRole('listitem')).toHaveLength(7);

		const item = (name: string) => {
			const row = within(people).getByText(name).closest('li');
			if (!row) throw new Error(`No review row for ${name}`);
			return within(row);
		};

		expect(item('Ravi Kumar').getByText('Excluded')).toBeInTheDocument();
		expect(
			item('Ravi Kumar').getByText('No Salary Profile covers the month')
		).toBeInTheDocument();
		expect(
			item('Ravi Kumar').getByRole('link', { name: 'Open Salary Profile' })
		).toHaveAttribute(
			'href',
			'/admin/payroll/salary-profiles/12?date=2026-08-01'
		);

		expect(
			item('Meera Nair').getByText('Covering agreement ids 21, 22')
		).toBeInTheDocument();
		expect(
			item('Kiran Shah').getByText('The Salary Profile monthly CTC is invalid')
		).toBeInTheDocument();
		expect(
			item('Dates To Fix').getByRole('link', { name: 'Open employee details' })
		).toHaveAttribute('href', '/employees');
		expect(
			item('No Slip Yet').getByRole('link', {
				name: 'Generate slips on this run',
			})
		).toHaveAttribute('href', '/admin/payroll#payroll-run-actions');
		expect(
			item('Left Before Month').getByText(
				'Employment ended 2026-07-20 (before 2026-08-01)'
			)
		).toBeInTheDocument();

		expect(screen.getByText(/resolve missing profiles/i)).toBeInTheDocument();
	});

	it('names a Payroll Slip that belongs to nobody the month expects', () => {
		render(
			<PayrollCompleteness
				error={false}
				readiness={readiness({
					eligible_count: 1,
					ready_count: 1,
					slip_count: 2,
					unexpected_slip_count: 1,
					people: [person(11, 'EMP011', 'Asha Rao')],
					slips_outside_roster: [
						{
							slip_id: 501,
							employee_id: 99,
							employee_code: 'EMP099',
							name: 'Outside Person',
							reason: 'slip_outside_roster',
							reason_label:
								'Payroll Slip belongs to no expected member for the month',
							fix: {
								label: 'Open Payroll Slip',
								href: '/admin/payroll/slips/501',
							},
						},
					],
				})}
			/>
		);

		const outside = screen.getByRole('list', {
			name: 'Payroll Slips outside the expected roster',
		});
		expect(within(outside).getByText('Outside Person')).toBeInTheDocument();
		expect(
			within(outside).getByText(
				'Payroll Slip belongs to no expected member for the month'
			)
		).toBeInTheDocument();
		expect(
			within(outside).getByRole('link', { name: 'Open Payroll Slip' })
		).toHaveAttribute('href', '/admin/payroll/slips/501');
	});

	it('keeps a historical run honest when it has no saved roster', () => {
		render(
			<PayrollCompleteness
				error={false}
				readiness={readiness({ basis: 'legacy', eligible_count: null })}
			/>
		);

		expect(screen.getByText(/no saved employee roster/i)).toBeInTheDocument();
		expect(
			screen.queryByRole('list', { name: 'Expected employees' })
		).not.toBeInTheDocument();
	});

	it('surfaces a failed completeness read', () => {
		render(<PayrollCompleteness error readiness={null} />);

		expect(screen.getByRole('alert')).toHaveTextContent(
			/unable to check payroll completeness/i
		);
	});
});
