// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import TimesheetReviewStrip from './review-strip';
import type { ProjectWorkReviewSummary } from '@/lib/project-work-reviews';

function review(
	overrides: Partial<ProjectWorkReviewSummary> = {}
): ProjectWorkReviewSummary {
	return {
		id: 21,
		project_id: 17,
		employee_id: 42,
		month: '2026-05',
		version: 1,
		status: 'reviewed',
		note: 'Checked daily entries',
		reviewed_by: 3,
		reviewed_by_name: 'Lead User',
		reviewed_at: '2026-06-02 04:00:00',
		project_code: 'PRJ-017',
		project_name: 'Riverside Works',
		...overrides,
	};
}

function row(reviewValue: ProjectWorkReviewSummary | null) {
	return {
		project_id: reviewValue?.project_id ?? 17,
		project_code: reviewValue?.project_code ?? 'PRJ-017',
		project_name: reviewValue?.project_name ?? 'Riverside Works',
		review: reviewValue,
	};
}

describe('TimesheetReviewStrip', () => {
	it('shows the reviewer, time, and optional note for a reviewed Project', () => {
		render(<TimesheetReviewStrip rows={[row(review())]} unavailable={false} />);

		const strip = screen.getByTestId('project-lead-reviews');
		expect(within(strip).getByText('PRJ-017')).toBeInTheDocument();
		expect(within(strip).getByText('Reviewed')).toBeInTheDocument();
		expect(within(strip).getByText(/Lead User/)).toBeInTheDocument();
		expect(within(strip).getByText(/Checked daily entries/)).toBeInTheDocument();
	});

	it('shows a withdrawn review and a Project that was never reviewed', () => {
		render(
			<TimesheetReviewStrip
				rows={[
					row(review({ status: 'withdrawn', note: null })),
					row(null),
				]}
				unavailable={false}
			/>
		);

		expect(screen.getByText('Withdrawn')).toBeInTheDocument();
		expect(screen.getByText('Not reviewed')).toBeInTheDocument();
	});

	it('does not present a failed review read as not reviewed', () => {
		render(<TimesheetReviewStrip rows={[]} unavailable />);

		expect(screen.getByText('Review state unavailable')).toBeInTheDocument();
		expect(screen.queryByText('Not reviewed')).toBeNull();
	});

	it('states when the month has no Project work to review', () => {
		render(<TimesheetReviewStrip rows={[]} unavailable={false} />);

		expect(
			screen.getByText('No Project work recorded for this month')
		).toBeInTheDocument();
	});

	it('exposes no pay amount, Pay Basis, or Payroll Slip text', () => {
		render(<TimesheetReviewStrip rows={[row(review())]} unavailable={false} />);

		const strip = screen.getByTestId('project-lead-reviews');
		expect(within(strip).queryByText(/pay basis/i)).toBeNull();
		expect(within(strip).queryByText(/net pay/i)).toBeNull();
		expect(within(strip).queryByText(/payroll slip/i)).toBeNull();
	});
});
