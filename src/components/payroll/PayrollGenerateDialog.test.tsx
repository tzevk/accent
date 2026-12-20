// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
	PayrollGenerateDialog,
	type PayrollBonusCandidate,
} from './PayrollGenerateDialog';

const candidates: PayrollBonusCandidate[] = [
	{
		employee_id: 4,
		employee_code: 'ATS0010',
		name: 'Satish Mhadgut',
		pay_stream: 'payroll',
		bonus: 3224,
	},
	{
		employee_id: 10,
		employee_code: 'ATS0174',
		name: 'Akshay Thavi',
		pay_stream: 'payroll',
		bonus: 2688,
	},
	{
		employee_id: 200,
		employee_code: 'ATS9001',
		name: 'Contract Person',
		pay_stream: 'contract',
		bonus: 1000,
	},
];

function renderDialog(
	onConfirm = vi.fn(),
	overrides: Partial<ComponentProps<typeof PayrollGenerateDialog>> = {}
) {
	render(
		<PayrollGenerateDialog
			open
			monthLabel="October 2026"
			stream="payroll"
			streamLabel="Payroll"
			candidates={candidates}
			onCancel={vi.fn()}
			onConfirm={onConfirm}
			{...overrides}
		/>
	);
	return onConfirm;
}

describe('PayrollGenerateDialog', () => {
	it('generates without bonus by default', async () => {
		const onConfirm = renderDialog();

		expect(screen.getByRole('dialog')).toBeTruthy();
		expect(
			screen.queryByRole('list', { name: 'Employees eligible for bonus' })
		).toBeNull();
		await userEvent.click(
			screen.getByRole('button', { name: 'Generate Payroll Slips' })
		);
		expect(onConfirm).toHaveBeenCalledWith({
			includeBonus: false,
			bonusEmployeeIds: [],
		});
	});

	it('lets HR select only the employees who receive their configured bonus', async () => {
		const onConfirm = renderDialog();

		await userEvent.click(
			screen.getByRole('checkbox', {
				name: /Include configured bonus for selected employees/,
			})
		);
		const list = screen.getByRole('list', {
			name: 'Employees eligible for bonus',
		});
		// Contract-stream candidates are not offered on the Payroll tab.
		expect(within(list).queryByText('Contract Person')).toBeNull();
		expect(within(list).getByText('Satish Mhadgut')).toBeTruthy();
		expect(within(list).getByText('₹2,688.00')).toBeTruthy();

		const confirm = screen.getByRole('button', {
			name: 'Generate Payroll Slips',
		});
		expect(confirm).toBeDisabled();

		await userEvent.click(
			within(list).getByRole('checkbox', { name: /Satish Mhadgut/ })
		);
		expect(confirm).not.toBeDisabled();
		await userEvent.click(confirm);
		expect(onConfirm).toHaveBeenCalledWith({
			includeBonus: true,
			bonusEmployeeIds: [4],
		});
	});

	it('filters candidates by name or code and can select all visible', async () => {
		const onConfirm = renderDialog();

		await userEvent.click(
			screen.getByRole('checkbox', {
				name: /Include configured bonus for selected employees/,
			})
		);
		await userEvent.type(
			screen.getByPlaceholderText('Search employee or code'),
			'ATS0174'
		);
		const list = screen.getByRole('list', {
			name: 'Employees eligible for bonus',
		});
		expect(within(list).queryByText('Satish Mhadgut')).toBeNull();
		expect(within(list).getByText('Akshay Thavi')).toBeTruthy();

		await userEvent.click(
			screen.getByRole('button', { name: 'Select visible' })
		);
		await userEvent.click(
			screen.getByRole('button', { name: 'Generate Payroll Slips' })
		);
		expect(onConfirm).toHaveBeenCalledWith({
			includeBonus: true,
			bonusEmployeeIds: [10],
		});
	});
});
