// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
	PayrollDraftReview,
	generationFailuresFromResults,
} from './PayrollDraftReview';

describe('PayrollDraftReview — stale drafts and named generation failures (#510)', () => {
	it('names each stale employee with the reason and offers explicit regeneration', async () => {
		const onRegenerate = vi.fn();
		render(
			<PayrollDraftReview
				staleEmployees={[
					{
						employee_id: 11,
						employee_name: 'Asha Rao',
						reason: 'Payroll terms changed after this draft was generated',
					},
					{
						employee_id: 12,
						employee_name: 'Ravi Kumar',
						reason: 'No calculation snapshot is recorded (older draft)',
					},
				]}
				onRegenerate={onRegenerate}
			/>
		);

		// The row names the employee; the compact button keeps the full
		// accessible name.
		expect(screen.getByText('Asha Rao', { exact: true })).toBeTruthy();
		expect(
			screen.getByText(/Payroll terms changed after this draft was generated/)
		).toBeTruthy();
		expect(screen.getByText('Ravi Kumar', { exact: true })).toBeTruthy();

		const regenerate = screen.getByRole('button', {
			name: /^Regenerate Asha Rao Payroll Slip$/,
		});
		expect(regenerate).toHaveTextContent('Regenerate');

		await userEvent.click(regenerate);

		expect(onRegenerate).toHaveBeenCalledTimes(1);
		expect(onRegenerate.mock.calls[0][0]).toMatchObject({
			employee_id: 11,
			employee_name: 'Asha Rao',
			reason: 'Payroll terms changed after this draft was generated',
		});
	});

	it('explains stale reason codes in words instead of showing the code', () => {
		render(
			<PayrollDraftReview
				staleEmployees={[
					{
						employee_id: 11,
						employee_name: 'Asha Rao',
						reason: 'terms_changed',
					},
					{
						employee_id: 12,
						employee_name: 'Ravi Kumar',
						reason: 'missing_snapshot',
					},
					{
						employee_id: 13,
						employee_name: 'Meera Nair',
						reason: 'adjustments_changed',
					},
				]}
				onRegenerate={vi.fn()}
			/>
		);

		expect(
			screen.getByText(/Pay terms changed after this draft was generated/)
		).toBeTruthy();
		expect(
			screen.getByText(/No calculation snapshot is recorded \(older draft\)/)
		).toBeTruthy();
		expect(
			screen.getByText(
				/signed payroll adjustment was recorded after this draft/
			)
		).toBeTruthy();
		expect(screen.queryByText(/terms_changed/)).toBeNull();
	});

	it('disables regeneration for a locked month', () => {
		render(
			<PayrollDraftReview
				staleEmployees={[
					{
						employee_id: 11,
						employee_name: 'Asha Rao',
						reason: 'Stale draft',
					},
				]}
				onRegenerate={vi.fn()}
				regenerateDisabled
			/>
		);

		const button = screen.getByRole('button', {
			name: /^Regenerate Asha Rao Payroll Slip$/,
		});

		expect(button).toHaveProperty('disabled', true);
		expect(button).toHaveAttribute(
			'title',
			'The month is locked by its finalized Payroll Run'
		);
		expect(button.getAttribute('aria-busy')).toBeNull();
	});

	it('shows the named Regenerating action, disabled, while that employee regenerates', () => {
		render(
			<PayrollDraftReview
				staleEmployees={[
					{
						employee_id: 11,
						employee_name: 'Asha Rao',
						reason: 'Stale draft',
					},
				]}
				onRegenerate={vi.fn()}
				regeneratingEmployeeId={11}
			/>
		);

		const button = screen.getByRole('button', {
			name: /^Regenerating Asha Rao Payroll Slip…$/,
		});

		expect(button).toHaveProperty('disabled', true);
		expect(button).toHaveAttribute('aria-busy', 'true');
		expect(
			screen.queryByRole('button', {
				name: /^Regenerate Asha Rao Payroll Slip$/,
			})
		).toBeNull();
	});

	it('names generation failures with their message, employee by employee', () => {
		render(
			<PayrollDraftReview
				generationFailures={[
					{
						employee_id: 13,
						employee_name: 'Meera Nair',
						message: 'No explicit monthly earnings are recorded',
					},
				]}
			/>
		);

		expect(screen.getByText('Meera Nair', { exact: true })).toBeTruthy();
		expect(
			screen.getByText(/No explicit monthly earnings are recorded/)
		).toBeTruthy();
	});

	it('renders nothing when there are no stale drafts or failures', () => {
		const { container } = render(<PayrollDraftReview />);

		expect(container.firstChild).toBeNull();
	});

	it('reads per-employee failures from the new failures field and the legacy errors field', () => {
		expect(
			generationFailuresFromResults({
				failed: 1,
				failures: [
					{
						employee_id: 13,
						employee_name: 'Meera Nair',
						message: 'Missing overtime rate',
					},
				],
			})
		).toEqual([
			{
				employee_id: 13,
				employee_name: 'Meera Nair',
				message: 'Missing overtime rate',
			},
		]);

		expect(
			generationFailuresFromResults({
				failed: 1,
				errors: [
					{
						employee_id: 14,
						name: 'Dev Patel',
						error: 'No active salary profile found',
					},
				],
			})
		).toEqual([
			{
				employee_id: 14,
				employee_name: 'Dev Patel',
				message: 'No active salary profile found',
			},
		]);

		expect(generationFailuresFromResults(null)).toEqual([]);
		expect(generationFailuresFromResults({ failed: 2 })).toEqual([]);
	});
});
