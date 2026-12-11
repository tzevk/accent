// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { TimesheetSubmission } from '@/server/timesheets/submissions';
import { TimesheetSubmissionSummary } from './submission-summary';

const submittedZero: TimesheetSubmission = {
	kind: 'submitted',
	submission: {
		id: '11111111-1111-4111-8111-111111111111',
		payable_hours: '0.000000000',
		revision: 'a'.repeat(64),
		submitted_at_ms: 1_700_000_000_000,
	},
};

describe('TimesheetSubmissionSummary', () => {
	it('shows an explicitly submitted zero as 0.00, separate from live Logged Hours', () => {
		render(
			<TimesheetSubmissionSummary
				loggedHours={6.5}
				submission={submittedZero}
			/>
		);

		expect(screen.getByText('Live Logged Hours')).toBeInTheDocument();
		expect(screen.getByText('6.50')).toBeInTheDocument();
		expect(screen.getByText('Submitted Payable Hours')).toBeInTheDocument();
		expect(screen.getByText('0.00')).toBeInTheDocument();
		expect(screen.queryByText('Not submitted')).not.toBeInTheDocument();
	});

	it('shows a missing submission as Not submitted, not zero', () => {
		render(
			<TimesheetSubmissionSummary
				loggedHours={2}
				submission={{ kind: 'missing' }}
			/>
		);

		expect(screen.getByText('Not submitted')).toBeInTheDocument();
		expect(screen.queryByText('0.00')).not.toBeInTheDocument();
	});

	it('shows a failed read as Unavailable for both figures', () => {
		render(
			<TimesheetSubmissionSummary
				loggedHours={null}
				submission={{ kind: 'unavailable' }}
			/>
		);

		expect(screen.getAllByText('Unavailable')).toHaveLength(2);
	});
});
