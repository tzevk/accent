// @vitest-environment jsdom
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PayrollTabs, type PayrollTabItem } from './PayrollTabs';

const payrollRunItems: PayrollTabItem[] = [
	{
		id: 'overview',
		label: 'Overview',
		content: (
			<div>
				<label htmlFor="employee-name">Employee name</label>
				<input id="employee-name" />
			</div>
		),
	},
	{
		id: 'employees',
		label: 'Employees',
		content: <p>Employee roster</p>,
	},
	{
		id: 'accounting',
		label: 'Accounting & Payment',
		content: <p>Payment records</p>,
	},
];

function Harness({ items = payrollRunItems }: { items?: PayrollTabItem[] }) {
	const [active, setActive] = useState('overview');
	return (
		<PayrollTabs
			label="Payroll Run"
			active={active}
			onChange={setActive}
			items={items}
		/>
	);
}

describe('PayrollTabs', () => {
	it('renders the exact labels with only the active tab selected and tabbable', () => {
		render(<Harness />);

		const tabs = screen.getAllByRole('tab');
		expect(tabs.map((tab) => tab.textContent)).toEqual([
			'Overview',
			'Employees',
			'Accounting & Payment',
		]);
		expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute(
			'aria-selected',
			'true'
		);
		expect(screen.getByRole('tab', { name: 'Employees' })).toHaveAttribute(
			'aria-selected',
			'false'
		);
		expect(
			screen.getByRole('tab', { name: 'Accounting & Payment' })
		).toHaveAttribute('aria-selected', 'false');
		expect(tabs.filter((tab) => tab.tabIndex === 0)).toEqual([
			screen.getByRole('tab', { name: 'Overview' }),
		]);
	});

	it('names each panel from its tab and keeps inactive panels mounted but hidden', () => {
		const { container } = render(<Harness />);

		const overviewTab = screen.getByRole('tab', { name: 'Overview' });
		const overviewPanel = screen.getByRole('tabpanel', { name: 'Overview' });
		expect(overviewTab.id).not.toBe('');
		expect(overviewPanel).toHaveAttribute('aria-labelledby', overviewTab.id);
		expect(overviewPanel).toBeVisible();

		// Inactive content stays in the document for form state, but is not
		// exposed as a visible panel.
		expect(screen.getByText('Employee roster')).toBeInTheDocument();
		// A hidden panel's accessible name is empty by spec (name computation
		// stops at hidden elements before aria-labelledby), so locate it by
		// the tab it is labelled by instead of by name.
		const employeesTab = screen.getByRole('tab', { name: 'Employees' });
		const employeesPanel = container.querySelector(
			`[role="tabpanel"][aria-labelledby="${employeesTab.id}"]`
		);
		expect(employeesPanel).not.toBeNull();
		expect(employeesPanel).toHaveAttribute('aria-labelledby', employeesTab.id);
		expect(employeesPanel).not.toBeVisible();
	});

	it('moves focus and selection with the arrow keys', async () => {
		const user = userEvent.setup();
		const { container } = render(<Harness />);

		await user.tab();
		const overviewTab = screen.getByRole('tab', { name: 'Overview' });
		expect(overviewTab).toHaveFocus();

		await user.keyboard('{ArrowRight}');
		const employeesTab = screen.getByRole('tab', { name: 'Employees' });
		expect(employeesTab).toHaveFocus();
		expect(employeesTab).toHaveAttribute('aria-selected', 'true');
		expect(overviewTab).toHaveAttribute('aria-selected', 'false');
		expect(screen.getByRole('tabpanel', { name: 'Employees' })).toBeVisible();
		const overviewPanel = container.querySelector(
			`[role="tabpanel"][aria-labelledby="${overviewTab.id}"]`
		);
		expect(overviewPanel).not.toBeNull();
		expect(overviewPanel).not.toBeVisible();

		await user.keyboard('{ArrowLeft}');
		expect(overviewTab).toHaveFocus();
		expect(overviewTab).toHaveAttribute('aria-selected', 'true');
	});

	it('wraps with the arrows and honours Home and End', async () => {
		const user = userEvent.setup();
		render(<Harness />);

		await user.tab();
		await user.keyboard('{ArrowLeft}');
		expect(
			screen.getByRole('tab', { name: 'Accounting & Payment' })
		).toHaveFocus();

		await user.keyboard('{ArrowRight}');
		expect(screen.getByRole('tab', { name: 'Overview' })).toHaveFocus();

		await user.keyboard('{End}');
		expect(
			screen.getByRole('tab', { name: 'Accounting & Payment' })
		).toHaveFocus();

		await user.keyboard('{Home}');
		expect(screen.getByRole('tab', { name: 'Overview' })).toHaveFocus();
	});

	it('keeps form values while another tab is shown', async () => {
		const user = userEvent.setup();
		render(<Harness />);

		const input = screen.getByLabelText('Employee name');
		await user.type(input, 'Asha Rao');

		await user.click(screen.getByRole('tab', { name: 'Employees' }));
		expect(input).toBeInTheDocument();
		expect(input).not.toBeVisible();

		await user.click(screen.getByRole('tab', { name: 'Overview' }));
		expect(screen.getByLabelText('Employee name')).toHaveValue('Asha Rao');
	});

	it('keeps the selected tab in view without changing the vertical scroll position', async () => {
		const user = userEvent.setup();
		const scrollIntoView = vi.fn();
		const original = HTMLElement.prototype.scrollIntoView;
		HTMLElement.prototype.scrollIntoView = scrollIntoView;

		try {
			render(<Harness />);
			expect(scrollIntoView).toHaveBeenCalledWith({
				block: 'nearest',
				inline: 'nearest',
			});

			scrollIntoView.mockClear();
			await user.click(screen.getByRole('tab', { name: 'Employees' }));
			expect(scrollIntoView).toHaveBeenCalledWith({
				block: 'nearest',
				inline: 'nearest',
			});
		} finally {
			if (original) HTMLElement.prototype.scrollIntoView = original;
			else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
		}
	});
});
