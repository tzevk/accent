// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HoursCell } from './hours-cell';
import { monthsForYear, type ProjectRow } from './model';

const mocks = vi.hoisted(() => ({ apiGet: vi.fn() }));

vi.mock('@/lib/api-client', () => ({ apiGet: mocks.apiGet }));

const EMPLOYEE = {
	kind: 'employee',
	id: 12,
	name: 'Asha Rao',
	hours: 6.25,
} as const;
const EXTERNAL = {
	kind: 'external',
	id: 34,
	name: 'Vikram Shah',
	hours: 2.25,
} as const;

function project(id: number, name = `Project ${id}`): ProjectRow {
	const hours = Array.from({ length: 12 }, () => 0);
	hours[1] = 8.5;
	return {
		id,
		name,
		number: `PRJ-${id}`,
		client: `Client ${id}`,
		hours,
		total: 8.5,
	};
}

interface BreakdownResponse {
	success: boolean;
	data: {
		contributors: {
			kind: string;
			id: number;
			name: string;
			hours: number;
		}[];
		total: number;
	};
}

function breakdown(
	contributors: BreakdownResponse['data']['contributors'] = [EMPLOYEE, EXTERNAL]
): BreakdownResponse {
	return {
		success: true,
		data: {
			contributors,
			total: contributors.reduce((sum, person) => sum + person.hours, 0),
		},
	};
}

interface Cell {
	row: ProjectRow;
	year?: number;
	index?: number;
	value?: number;
}

function matrix(cells: readonly Cell[], year = 2026) {
	return (
		<table>
			<tbody>
				<tr>
					{cells.map((cell) => {
						const index = cell.index ?? 1;
						const cellYear = cell.year ?? year;
						return (
							<HoursCell
								key={cell.row.id}
								row={cell.row}
								year={cellYear}
								month={monthsForYear(cellYear)[index]}
								index={index}
								value={cell.value ?? 8.5}
							/>
						);
					})}
				</tr>
			</tbody>
		</table>
	);
}

function renderMatrix(cells: readonly Cell[], year = 2026) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const view = (next: readonly Cell[], nextYear = year) => (
		<QueryClientProvider client={client}>
			{matrix(next, nextYear)}
		</QueryClientProvider>
	);
	return { client, view, ...render(view(cells)) };
}

beforeEach(() => {
	mocks.apiGet.mockReset();
	mocks.apiGet.mockResolvedValue(breakdown());
});

describe('Project-wise Manhours contributor details', () => {
	it('makes populated cells openable and leaves empty cells without an action', () => {
		renderMatrix([
			{ row: project(1), value: 8.5 },
			{ row: project(2), value: 0 },
		]);

		const [populated, empty] = screen.getAllByRole('cell');
		expect(populated).toHaveTextContent('8.50');
		expect(within(populated).getByRole('button')).toHaveAccessibleName(/8\.50/);
		expect(empty).toHaveTextContent('—');
		expect(within(empty).queryByRole('button')).not.toBeInTheDocument();
	});

	it('reloads a reopened breakdown so a corrected log is never stale', async () => {
		const user = userEvent.setup();
		renderMatrix([{ row: project(1) }]);
		const trigger = screen.getByRole('button', { name: /8\.50/ });
		await user.click(trigger);
		await screen.findByRole('table', { name: /Contributors to/ });
		await user.click(screen.getByRole('button', { name: 'Close' }));
		await waitFor(() =>
			expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
		);

		mocks.apiGet.mockResolvedValue(breakdown([{ ...EMPLOYEE, hours: 1.75 }]));
		await user.click(trigger);

		const reopened = await screen.findByRole('table', {
			name: /Contributors to/,
		});
		expect(within(reopened).getAllByText('1.75')).toHaveLength(2);
		expect(within(reopened).queryByText('6.25')).not.toBeInTheDocument();
	});

	it('opens by keyboard and reconciles both worker kinds to 8.50', async () => {
		const user = userEvent.setup();
		renderMatrix([{ row: project(1) }]);

		const trigger = screen.getByRole('button', { name: /8\.50/ });
		await user.tab();
		expect(trigger).toHaveFocus();
		await user.keyboard('{Enter}');

		const dialog = await screen.findByRole('dialog', {
			name: /Project 1.*May 2026/,
		});
		expect(mocks.apiGet).toHaveBeenCalledWith(
			'/api/reports/project-manhours/contributors?year=2026&projectId=1&month=1'
		);
		expect(trigger).toHaveAttribute('aria-expanded', 'true');

		expect(
			within(dialog).getByRole('rowheader', { name: 'Asha Rao' })
		).toBeInTheDocument();
		expect(
			within(dialog).getByRole('rowheader', { name: 'Vikram Shah' })
		).toBeInTheDocument();
		expect(within(dialog).getByText('Employee')).toBeInTheDocument();
		expect(
			within(dialog).getByText('External Team Member')
		).toBeInTheDocument();
		expect(within(dialog).getByText('6.25')).toBeInTheDocument();
		expect(within(dialog).getByText('2.25')).toBeInTheDocument();

		const totalRow = within(dialog)
			.getByRole('rowheader', { name: 'Total' })
			.closest('tr') as HTMLElement;
		expect(within(totalRow).getByText('8.50')).toBeInTheDocument();
	});

	it('shows the unrounded total instead of re-adding rounded worker rows', async () => {
		const user = userEvent.setup();
		mocks.apiGet.mockResolvedValue(
			breakdown([
				{ kind: 'employee', id: 1, name: 'First Person', hours: 4.004 },
				{ kind: 'external', id: 2, name: 'Second Person', hours: 4.004 },
			])
		);
		renderMatrix([{ row: project(1) }]);

		await user.click(screen.getByRole('button', { name: /8\.50/ }));
		const dialog = await screen.findByRole('dialog');
		const totalRow = within(dialog)
			.getByRole('rowheader', { name: 'Total' })
			.closest('tr') as HTMLElement;

		// Each worker displays 4.00, but 8.008 rounds to 8.01 only after summing.
		expect(within(totalRow).getByText('8.01')).toBeInTheDocument();
		expect(within(totalRow).queryByText('8.00')).not.toBeInTheDocument();
	});

	it('returns focus to the cell after Escape and after Close', async () => {
		const user = userEvent.setup();
		renderMatrix([{ row: project(1) }]);
		const trigger = screen.getByRole('button', { name: /8\.50/ });

		await user.click(trigger);
		await screen.findByRole('dialog');
		await user.keyboard('{Escape}');
		await waitFor(() =>
			expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
		);
		expect(trigger).toHaveFocus();
		expect(trigger).toHaveAttribute('aria-expanded', 'false');

		await user.click(trigger);
		const again = await screen.findByRole('dialog');
		await user.click(within(again).getByRole('button', { name: 'Close' }));
		await waitFor(() =>
			expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
		);
		expect(trigger).toHaveFocus();
	});

	it('never shows the previous cell while the next one loads', async () => {
		const user = userEvent.setup();
		const next = Promise.withResolvers<BreakdownResponse>();
		mocks.apiGet.mockImplementation((url: string) =>
			url.includes('projectId=1') ? Promise.resolve(breakdown()) : next.promise
		);
		renderMatrix([{ row: project(1) }, { row: project(2) }]);
		const [first, second] = screen.getAllByRole('button', { name: /8\.50/ });

		await user.click(first);
		await screen.findByRole('rowheader', { name: 'Asha Rao' });
		await user.keyboard('{Escape}');

		await user.click(second);
		expect(await screen.findByRole('status')).toHaveTextContent(
			'Loading contributors'
		);
		expect(screen.queryByText('Asha Rao')).not.toBeInTheDocument();

		next.resolve(
			breakdown([{ kind: 'external', id: 77, name: 'Meera Nair', hours: 8.5 }])
		);
		expect(
			await screen.findByRole('rowheader', { name: 'Meera Nair' })
		).toBeInTheDocument();
		expect(screen.queryByText('Asha Rao')).not.toBeInTheDocument();
	});

	it('refetches for a changed year instead of reusing the old breakdown', async () => {
		const user = userEvent.setup();
		const next = Promise.withResolvers<BreakdownResponse>();
		mocks.apiGet
			.mockResolvedValueOnce(breakdown())
			.mockReturnValueOnce(next.promise);
		const { rerender, view } = renderMatrix([{ row: project(1) }], 2026);

		await user.click(screen.getByRole('button', { name: /8\.50/ }));
		await screen.findByRole('rowheader', { name: 'Asha Rao' });

		rerender(view([{ row: project(1), year: 2025 }], 2025));
		expect(await screen.findByRole('status')).toHaveTextContent(
			'Loading contributors'
		);
		expect(screen.queryByText('Asha Rao')).not.toBeInTheDocument();
		expect(mocks.apiGet).toHaveBeenLastCalledWith(
			'/api/reports/project-manhours/contributors?year=2025&projectId=1&month=1'
		);

		next.resolve(
			breakdown([{ kind: 'employee', id: 90, name: 'Bilal Khan', hours: 8.5 }])
		);
		expect(
			await screen.findByRole('rowheader', { name: 'Bilal Khan' })
		).toBeInTheDocument();
	});

	it('keeps same-name contributors distinct by kind and id', async () => {
		const user = userEvent.setup();
		mocks.apiGet.mockResolvedValue(
			breakdown([
				{ kind: 'employee', id: 5, name: 'Asha', hours: 4 },
				{ kind: 'external', id: 9, name: 'Asha', hours: 4.5 },
			])
		);
		renderMatrix([{ row: project(1) }]);

		await user.click(screen.getByRole('button', { name: /8\.50/ }));
		const dialog = await screen.findByRole('dialog');
		const people = within(dialog).getAllByRole('rowheader', { name: /Asha/ });

		expect(people).toHaveLength(2);
		expect(people[0]).toHaveTextContent('Asha (Employee #5)');
		expect(people[1]).toHaveTextContent('Asha (External Team Member #9)');
	});

	it('distinguishes a failed request from no contributors and retries it', async () => {
		const user = userEvent.setup();
		mocks.apiGet
			.mockRejectedValueOnce(new Error('Database unavailable'))
			.mockResolvedValueOnce(breakdown());
		renderMatrix([{ row: project(1) }]);

		await user.click(screen.getByRole('button', { name: /8\.50/ }));
		const alert = await screen.findByRole('alert');
		expect(alert).toHaveTextContent("Couldn't load contributors");
		expect(alert).toHaveTextContent('Database unavailable');
		expect(screen.queryByText(/No contributors/)).not.toBeInTheDocument();

		await user.click(within(alert).getByRole('button', { name: 'Retry' }));
		expect(
			await screen.findByRole('rowheader', { name: 'Asha Rao' })
		).toBeInTheDocument();
	});

	it('says when a cell has no contributors instead of reporting a failure', async () => {
		const user = userEvent.setup();
		mocks.apiGet.mockResolvedValue(breakdown([]));
		renderMatrix([{ row: project(1) }]);

		await user.click(screen.getByRole('button', { name: /8\.50/ }));
		expect(
			await screen.findByText(/No contributors recorded/)
		).toBeInTheDocument();
		expect(screen.queryByRole('alert')).not.toBeInTheDocument();
	});

	it.each([401, 403])(
		'explains a %i answer on the detail request as denied access',
		async (status) => {
			const user = userEvent.setup();
			mocks.apiGet.mockRejectedValue(
				Object.assign(new Error('Forbidden'), { status })
			);
			renderMatrix([{ row: project(1) }]);

			await user.click(screen.getByRole('button', { name: /8\.50/ }));
			const alert = await screen.findByRole('alert');
			expect(alert).toHaveTextContent(/permission/i);
		}
	);
});
