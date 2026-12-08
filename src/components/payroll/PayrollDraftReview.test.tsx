// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import PayrollDraftReview from './PayrollDraftReview';
import type { PayrollReadiness } from './PayrollCompleteness';

const readiness = (
	overrides: Partial<PayrollReadiness> = {}
): PayrollReadiness => ({
	basis: 'live',
	eligible_count: 2,
	ready_count: 2,
	slip_count: 2,
	missing_slip_count: 0,
	missing_profile_count: 0,
	ambiguous_salary_count: 0,
	unpriced_salary_count: 0,
	employment_issue_count: 0,
	unexpected_slip_count: 0,
	excluded_count: 0,
	stale_count: 1,
	can_finalize: true,
	people: [
		{
			employee_id: 11,
			employee_code: 'EMP011',
			name: 'Asha Rao',
			has_slip: true,
			slip_id: 55,
			slip_payment_status: 'pending',
			pay_basis: 'hourly',
			stale: true,
			stale_reasons: [
				{
					code: 'timesheet_resubmitted',
					label: 'The Timesheet was resubmitted at a new version',
				},
			],
			state: 'ready',
		},
		{
			employee_id: 12,
			employee_code: 'EMP012',
			name: 'Ravi Kumar',
			has_slip: true,
			slip_id: 56,
			slip_payment_status: 'pending',
			pay_basis: 'monthly',
			stale: false,
			stale_reasons: [],
			state: 'ready',
		},
	],
	...overrides,
});

afterEach(cleanup);

describe('PayrollDraftReview — run stale state (#493)', () => {
	it('names the draft count and only the stale Employee’s reason', () => {
		const { container } = render(
			<PayrollDraftReview
				month="2026-08-01"
				readiness={readiness()}
				onChanged={() => {}}
			/>
		);

		const text = container.textContent ?? '';
		expect(text).toContain('Draft review');
		expect(text).toContain('Asha Rao');
		expect(text).toContain('Stale');
		expect(text).toContain('The Timesheet was resubmitted at a new version');
		expect(text).toContain('Ravi Kumar');
		expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(0);
	});

	it('lists only unsubmitted drafts after a partial submission', () => {
		const { container } = render(
			<PayrollDraftReview
				month="2026-08-01"
				readiness={readiness({
					people: [
						{
							employee_id: 11,
							employee_code: 'EMP011',
							name: 'Asha Rao',
							has_slip: true,
							slip_id: 55,
							slip_payment_status: 'pending',
							submitted_at: '2026-09-01 10:00:00',
							state: 'ready',
						},
						{
							employee_id: 12,
							employee_code: 'EMP012',
							name: 'Ravi Kumar',
							has_slip: true,
							slip_id: 56,
							slip_payment_status: 'pending',
							submitted_at: null,
							state: 'excluded',
							reason: 'salary_profile_missing',
							reason_label: 'No Salary Profile covers the month',
						},
					],
				})}
				onChanged={() => {}}
			/>
		);

		const text = container.textContent ?? '';
		expect(text).toContain('Ravi Kumar');
		expect(text).not.toContain('Asha Rao');
	});

	it('renders nothing for a frozen run or a month with no drafts', () => {
		const frozen = render(
			<PayrollDraftReview
				month="2026-08-01"
				readiness={readiness({ basis: 'frozen' })}
				onChanged={() => {}}
			/>
		);
		expect(frozen.container.textContent).toBe('');

		const none = render(
			<PayrollDraftReview
				month="2026-08-01"
				readiness={readiness({ people: [] })}
				onChanged={() => {}}
			/>
		);
		expect(none.container.textContent).toBe('');
	});
});
