// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { monthsForYear, type ProjectRow, type Report } from './model';
import type * as ModelModule from './model';

const mocks = vi.hoisted(() => ({
	apiGet: vi.fn(),
	can: vi.fn(),
	session: {
		loading: false,
		user: {
			is_super_admin: false as boolean | number | null,
			field_permissions: undefined as unknown,
		},
	},
}));

vi.mock('@/components/Navbar', () => ({ default: () => <nav>Navbar</nav> }));
vi.mock('@/lib/api-client', () => ({ apiGet: mocks.apiGet }));
vi.mock('@/utils/client-rbac', () => ({
	useSessionRBAC: () => ({
		loading: mocks.session.loading,
		user: mocks.session.user,
		can: mocks.can,
		RESOURCES: { REPORTS: 'reports' },
		PERMISSIONS: { READ: 'read' },
	}),
}));
// The IST year rule is pinned in model.test.ts; the page only needs a fixed
// clock so its default and request are deterministic.
vi.mock('./model', async (importOriginal) => {
	const actual = await importOriginal<typeof ModelModule>();
	return { ...actual, currentYear: () => 2026 };
});

import ProjectManhoursPage from './page';

const EMPTY = '—';

function row(id: number, values: Record<number, number> = {}): ProjectRow {
	const hours = Array.from({ length: 12 }, (_, index) => values[index] ?? 0);
	return {
		id,
		name: `Project ${id}`,
		number: `PRJ-00${id}`,
		client: `Client ${id}`,
		hours,
		total: hours.reduce((sum, value) => sum + value, 0),
	};
}

function sampleReport(): Report {
	return {
		year: 2026,
		months: monthsForYear(2026),
		rows: [
			{
				...row(1, { 0: 6.25 }),
				name: 'Alpha Project',
			},
			{
				...row(2, { 0: 2.25, 1: 1.5 }),
				name: 'Beta Project',
			},
		],
	};
}

function fieldPermissions(key: string, permission: string) {
	return {
		modules: {
			reports: {
				sections: {
					report_access: {
						enabled: true,
						fields: { [key]: { permission } },
					},
				},
			},
		},
	};
}

function renderPage() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ProjectManhoursPage />
		</QueryClientProvider>
	);
}

beforeEach(() => {
	mocks.apiGet.mockReset();
	mocks.can.mockReset();
	mocks.session.loading = false;
	mocks.session.user = {
		is_super_admin: false,
		field_permissions: undefined,
	};
	mocks.can.mockReturnValue(false);
	mocks.apiGet.mockResolvedValue({ success: true, data: sampleReport() });
});

describe('Project-wise Manhours access', () => {
	it('denies the page without a report grant', async () => {
		renderPage();

		expect(await screen.findByText('Access Denied')).toBeInTheDocument();
		expect(mocks.apiGet).not.toHaveBeenCalled();
	});

	it('shows the access check while the session loads', () => {
		mocks.session.loading = true;
		renderPage();

		expect(screen.getByRole('status')).toHaveTextContent('Checking access');
		expect(mocks.apiGet).not.toHaveBeenCalled();
	});

	it('allows a super admin', async () => {
		mocks.session.user = { is_super_admin: true, field_permissions: undefined };
		renderPage();

		expect(
			await screen.findByRole('table', { name: /Project-wise Manhours/ })
		).toBeInTheDocument();
	});

	it('allows reports read', async () => {
		mocks.can.mockReturnValue(true);
		renderPage();

		expect(
			await screen.findByRole('table', { name: /Project-wise Manhours/ })
		).toBeInTheDocument();
	});

	it.each([
		['project_activities', 'view'],
		['project_activities', 'edit'],
		['project_reports', 'view'],
		['project_reports', 'edit'],
	])('allows the %s %s field grant', async (key, permission) => {
		mocks.session.user = {
			is_super_admin: false,
			field_permissions: fieldPermissions(key, permission),
		};
		renderPage();

		expect(
			await screen.findByRole('table', { name: /Project-wise Manhours/ })
		).toBeInTheDocument();
	});

	it.each([401, 403])(
		'shows Access Denied when the API answers %i',
		async (status) => {
			mocks.session.user = {
				is_super_admin: true,
				field_permissions: undefined,
			};
			mocks.apiGet.mockRejectedValue(
				Object.assign(new Error('Forbidden'), { status })
			);
			renderPage();

			expect(await screen.findByText('Access Denied')).toBeInTheDocument();
			expect(screen.queryByRole('alert')).not.toBeInTheDocument();
		}
	);
});

describe('Project-wise Manhours report', () => {
	// An ordinary reports reader is the normal viewer here; the access suite
	// above owns the denial cases. This mirrors the real session's `can`.
	beforeEach(() => {
		mocks.can.mockImplementation(
			(resource: string, permission: string) =>
				resource === 'reports' && permission === 'read'
		);
	});
	it('defaults the year picker to the current financial year', async () => {
		renderPage();

		expect(screen.getByLabelText('Financial year')).toHaveValue('2026');
		await waitFor(() =>
			expect(mocks.apiGet).toHaveBeenCalledWith(
				'/api/reports/project-manhours?year=2026'
			)
		);
	});

	it('requests the selected year when the year changes', async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole('table', { name: /Project-wise Manhours/ });

		mocks.apiGet.mockResolvedValueOnce({
			success: true,
			data: { ...sampleReport(), year: 2024, months: monthsForYear(2024) },
		});
		await user.selectOptions(screen.getByLabelText('Financial year'), '2024');

		await waitFor(() =>
			expect(mocks.apiGet).toHaveBeenCalledWith(
				'/api/reports/project-manhours?year=2024'
			)
		);
		expect(
			await screen.findByRole('columnheader', { name: 'Apr 2024' })
		).toBeInTheDocument();
	});

	it('renders month columns, project identity, decimal hours and dashes', async () => {
		renderPage();
		const table = await screen.findByRole('table', {
			name: /Project-wise Manhours/,
		});

		for (const month of ['Apr 2026', 'Jan 2027', 'Mar 2027', 'Total']) {
			expect(
				within(table).getByRole('columnheader', { name: month })
			).toBeInTheDocument();
		}

		// Each body row is 12 month cells (Apr 2026–Mar 2027) then the Total
		// cell; the project identity sits in the row header, not a cell.
		const alpha = within(table).getByRole('rowheader', {
			name: /Alpha Project/,
		});
		const alphaRow = alpha.closest('tr') as HTMLElement;
		expect(within(alphaRow).getByText('PRJ-001')).toBeInTheDocument();
		const alphaCells = within(alphaRow).getAllByRole('cell');
		expect(alphaCells).toHaveLength(13);
		expect(alphaCells[0]).toHaveTextContent('6.25');
		expect(alphaCells.slice(1, 12).map((cell) => cell.textContent)).toEqual(
			Array.from({ length: 11 }, () => EMPTY)
		);
		expect(alphaCells[12]).toHaveTextContent('6.25');

		const beta = within(table).getByRole('rowheader', { name: /Beta Project/ });
		const betaRow = beta.closest('tr') as HTMLElement;
		const betaCells = within(betaRow).getAllByRole('cell');
		expect(betaCells).toHaveLength(13);
		expect(betaCells[0]).toHaveTextContent('2.25');
		expect(betaCells[1]).toHaveTextContent('1.50');
		expect(betaCells.slice(2, 12).map((cell) => cell.textContent)).toEqual(
			Array.from({ length: 10 }, () => EMPTY)
		);
		expect(betaCells[12]).toHaveTextContent('3.75');
	});

	it('keeps same-name Projects separate by identity', async () => {
		mocks.apiGet.mockResolvedValue({
			success: true,
			data: {
				year: 2026,
				months: monthsForYear(2026),
				rows: [
					{ ...row(10, { 0: 1 }), name: 'Alpha' },
					{ ...row(20, { 0: 2 }), name: 'Alpha' },
				],
			},
		});
		renderPage();
		const table = await screen.findByRole('table', {
			name: /Project-wise Manhours/,
		});

		expect(
			within(table).getAllByRole('rowheader', { name: /Alpha/ })
		).toHaveLength(2);
		const footer = within(table)
			.getByRole('rowheader', { name: 'Total' })
			.closest('tr') as HTMLElement;
		expect(within(footer).getAllByRole('cell')[0]).toHaveTextContent('3.00');
	});

	it('shows monthly and grand totals in the footer', async () => {
		renderPage();
		const table = await screen.findByRole('table', {
			name: /Project-wise Manhours/,
		});

		const footer = within(table)
			.getByRole('rowheader', { name: 'Total' })
			.closest('tr') as HTMLElement;
		const cells = within(footer).getAllByRole('cell');

		expect(cells[0]).toHaveTextContent('8.50');
		expect(cells[1]).toHaveTextContent('1.50');
		expect(cells[2]).toHaveTextContent(EMPTY);
		expect(cells[12]).toHaveTextContent('10.00');
	});

	it('hides zero-hour projects initially', async () => {
		const report = sampleReport();
		report.rows.push(row(3));
		mocks.apiGet.mockResolvedValue({ success: true, data: report });
		renderPage();

		await screen.findByRole('table', { name: /Project-wise Manhours/ });
		expect(screen.queryByText('Project 3')).not.toBeInTheDocument();
	});

	it('distinguishes an empty year from a failed request', async () => {
		mocks.apiGet.mockResolvedValue({
			success: true,
			data: { year: 2026, months: monthsForYear(2026), rows: [row(3)] },
		});
		renderPage();

		expect(
			await screen.findByText(/No Projects with Logged Hours/)
		).toBeInTheDocument();
		expect(screen.queryByRole('table')).not.toBeInTheDocument();
	});

	it('shows a failed request instead of zero totals, and retries it', async () => {
		const user = userEvent.setup();
		mocks.apiGet
			.mockRejectedValueOnce(new Error('Database unavailable'))
			.mockResolvedValueOnce({ success: true, data: sampleReport() });
		renderPage();

		expect(
			await screen.findByRole('heading', {
				name: /Couldn't load Project-wise Manhours/,
			})
		).toBeInTheDocument();
		expect(screen.getByText('Database unavailable')).toBeInTheDocument();
		expect(screen.queryByRole('table')).not.toBeInTheDocument();

		await user.click(screen.getByRole('button', { name: 'Retry' }));
		expect(
			await screen.findByRole('table', { name: /Project-wise Manhours/ })
		).toBeInTheDocument();
	});

	it('shows a loading state while the report is pending', () => {
		mocks.apiGet.mockReturnValue(new Promise(() => {}));
		renderPage();

		expect(screen.getByRole('status')).toHaveTextContent(
			'Loading Project-wise Manhours'
		);
	});

	it('keeps the matrix in a labelled, focusable scroll region', async () => {
		renderPage();

		const region = await screen.findByRole('region', {
			name: 'Project-wise Manhours matrix',
		});
		expect(region).toHaveAttribute('tabindex', '0');
	});

	it('searches by Project name, number and client', async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole('table', { name: /Project-wise Manhours/ });
		const search = screen.getByLabelText('Search Projects');

		await user.type(search, 'beta');
		expect(
			screen.getByRole('rowheader', { name: /Beta Project/ })
		).toBeInTheDocument();
		expect(
			screen.queryByRole('rowheader', { name: /Alpha Project/ })
		).not.toBeInTheDocument();

		await user.clear(search);
		await user.type(search, 'PRJ-001');
		expect(
			screen.getByRole('rowheader', { name: /Alpha Project/ })
		).toBeInTheDocument();
		expect(
			screen.queryByRole('rowheader', { name: /Beta Project/ })
		).not.toBeInTheDocument();

		await user.clear(search);
		await user.type(search, 'Client 2');
		expect(
			screen.getByRole('rowheader', { name: /Beta Project/ })
		).toBeInTheDocument();
		expect(
			screen.queryByRole('rowheader', { name: /Alpha Project/ })
		).not.toBeInTheDocument();
	});

	it('combines the search with the zero-hour toggle', async () => {
		const report = sampleReport();
		report.rows.push({ ...row(3), name: 'Zero Active' });
		report.rows.push({ ...row(4), name: 'Zero Completed' });
		mocks.apiGet.mockResolvedValue({ success: true, data: report });
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole('table', { name: /Project-wise Manhours/ });
		expect(screen.queryByText('Zero Active')).not.toBeInTheDocument();

		await user.type(screen.getByLabelText('Search Projects'), 'zero');
		expect(
			await screen.findByText('No Projects match your filters.')
		).toBeInTheDocument();

		await user.click(screen.getByLabelText('Show zero-hour Projects'));
		expect(
			screen.getByRole('rowheader', { name: /Zero Active/ })
		).toBeInTheDocument();
		expect(
			screen.getByRole('rowheader', { name: /Zero Completed/ })
		).toBeInTheDocument();
		expect(
			screen.queryByRole('rowheader', { name: /Beta Project/ })
		).not.toBeInTheDocument();
	});

	it('recalculates footer totals for the filtered rows before rounding', async () => {
		mocks.apiGet.mockResolvedValue({
			success: true,
			data: {
				year: 2026,
				months: monthsForYear(2026),
				rows: [
					{ ...row(1, { 0: 1.004 }), name: 'First', number: 'AA-1' },
					{ ...row(2, { 0: 1.004 }), name: 'Second', number: 'AA-2' },
					{ ...row(9, { 0: 5 }), name: 'Ninth', number: 'BB-9' },
				],
			},
		});
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole('table', { name: /Project-wise Manhours/ });

		await user.type(screen.getByLabelText('Search Projects'), 'AA-');
		const footer = screen
			.getByRole('rowheader', { name: 'Total' })
			.closest('tr') as HTMLElement;
		const cells = within(footer).getAllByRole('cell');

		// 1.004 + 1.004 is 2.008: each cell rounds to 1.00, the sum to 2.01.
		expect(cells[0]).toHaveTextContent('2.01');
		expect(cells[12]).toHaveTextContent('2.01');
	});

	it('shows each annual total from its month values', async () => {
		mocks.apiGet.mockResolvedValue({
			success: true,
			data: {
				year: 2026,
				months: monthsForYear(2026),
				rows: [{ ...row(1, { 0: 2 }), total: 99 }],
			},
		});
		renderPage();
		await screen.findByRole('table', { name: /Project-wise Manhours/ });

		const projectRow = screen
			.getByRole('rowheader', { name: /Project 1/ })
			.closest('tr') as HTMLElement;
		expect(within(projectRow).getAllByRole('cell')[12]).toHaveTextContent(
			'2.00'
		);
		const footer = screen
			.getByRole('rowheader', { name: 'Total' })
			.closest('tr') as HTMLElement;
		expect(within(footer).getAllByRole('cell')[12]).toHaveTextContent('2.00');
	});

	it('sorts a month numerically in both directions, with empty cells as zero', async () => {
		mocks.apiGet.mockResolvedValue({
			success: true,
			data: {
				year: 2026,
				months: monthsForYear(2026),
				rows: [
					{ ...row(1, { 0: 2 }), name: 'Two' },
					{ ...row(2, { 1: 1 }), name: 'None in April' },
					{ ...row(3, { 0: 4 }), name: 'Four' },
				],
			},
		});
		const user = userEvent.setup();
		renderPage();
		const table = await screen.findByRole('table', {
			name: /Project-wise Manhours/,
		});
		const april = within(table).getByRole('columnheader', { name: 'Apr 2026' });
		const button = within(april).getByRole('button');

		await user.click(button);
		expect(april).toHaveAttribute('aria-sort', 'ascending');
		expect(projectOrder()).toEqual(['None in April', 'Two', 'Four']);

		await user.click(button);
		expect(april).toHaveAttribute('aria-sort', 'descending');
		expect(projectOrder()).toEqual(['Four', 'Two', 'None in April']);
	});

	it('sorts the annual total from the keyboard', async () => {
		mocks.apiGet.mockResolvedValue({
			success: true,
			data: {
				year: 2026,
				months: monthsForYear(2026),
				rows: [
					{ ...row(1, { 0: 3 }), name: 'Three' },
					{ ...row(2, { 0: 1 }), name: 'One' },
					{ ...row(3, { 0: 2 }), name: 'Two' },
				],
			},
		});
		const user = userEvent.setup();
		renderPage();
		const table = await screen.findByRole('table', {
			name: /Project-wise Manhours/,
		});
		const total = within(table).getByRole('columnheader', { name: 'Total' });
		within(total).getByRole('button').focus();

		await user.keyboard('{Enter}');
		expect(total).toHaveAttribute('aria-sort', 'ascending');
		expect(projectOrder()).toEqual(['One', 'Two', 'Three']);

		await user.keyboard('{Enter}');
		expect(total).toHaveAttribute('aria-sort', 'descending');
		expect(projectOrder()).toEqual(['Three', 'Two', 'One']);
	});

	it('distinguishes no matches and restores the year selection when cleared', async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole('table', { name: /Project-wise Manhours/ });

		await user.type(
			screen.getByLabelText('Search Projects'),
			'nothing matches'
		);
		expect(
			screen.getByText('No Projects match your filters.')
		).toBeInTheDocument();
		expect(screen.queryByRole('table')).not.toBeInTheDocument();

		await user.click(screen.getByRole('button', { name: 'Clear filters' }));
		const table = await screen.findByRole('table', {
			name: /Project-wise Manhours/,
		});
		expect(within(table).getAllByRole('rowheader')).toHaveLength(3);
		const footer = within(table)
			.getByRole('rowheader', { name: 'Total' })
			.closest('tr') as HTMLElement;
		expect(within(footer).getAllByRole('cell')[12]).toHaveTextContent('10.00');
	});
});

describe('Project-wise Manhours Excel download', () => {
	const fetchMock = vi.fn();

	beforeEach(() => {
		mocks.can.mockReturnValue(true);
		fetchMock.mockReset();
		vi.stubGlobal('fetch', fetchMock);
		URL.createObjectURL = vi.fn(() => 'blob:report');
		URL.revokeObjectURL = vi.fn();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('downloads the current year, filters and sort under the server filename', async () => {
		const user = userEvent.setup();
		const saved: string[] = [];
		vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
			this: HTMLAnchorElement
		) {
			saved.push(this.download);
		});
		fetchMock.mockResolvedValue(
			new Response('workbook', {
				headers: {
					'Content-Disposition':
						'attachment; filename="Project_Manhours_2026-27.xlsx"',
				},
			})
		);
		renderPage();
		await screen.findByRole('table');

		await user.type(screen.getByLabelText('Search Projects'), 'Beta');
		await user.click(screen.getByLabelText('Show zero-hour Projects'));
		await user.click(screen.getByRole('button', { name: 'May 2026' }));
		await user.click(screen.getByRole('button', { name: 'Download Excel' }));

		await waitFor(() =>
			expect(saved).toEqual(['Project_Manhours_2026-27.xlsx'])
		);
		const url = new URL(String(fetchMock.mock.calls[0][0]), 'http://localhost');
		expect(url.pathname).toBe('/api/reports/project-manhours/download');
		expect(Object.fromEntries(url.searchParams)).toEqual({
			year: '2026',
			search: 'Beta',
			zeroHours: '1',
			sort: '1',
			direction: 'asc',
		});
		expect(screen.queryByRole('alert')).not.toBeInTheDocument();
	});

	it('shows a failed download and saves nothing', async () => {
		const user = userEvent.setup();
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, 'click')
			.mockImplementation(() => {});
		fetchMock.mockResolvedValue(
			Response.json({ success: false, error: 'Export broke' }, { status: 500 })
		);
		renderPage();
		await screen.findByRole('table');

		await user.click(screen.getByRole('button', { name: 'Download Excel' }));

		expect(await screen.findByRole('alert')).toHaveTextContent('Export broke');
		expect(click).not.toHaveBeenCalled();
		expect(screen.getByRole('table')).toBeInTheDocument();
	});
});

describe('Project-wise Manhours print', () => {
	it('prints the selected year and search without changing the view', async () => {
		mocks.can.mockReturnValue(true);
		const print = vi.fn();
		vi.stubGlobal('print', print);
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole('table');
		await user.type(screen.getByLabelText('Search Projects'), 'Beta');

		await user.click(screen.getByRole('button', { name: 'Print' }));

		expect(print).toHaveBeenCalledOnce();
		expect(
			screen.getByText('Financial year 2026–27 · Search: Beta')
		).toBeInTheDocument();
		expect(screen.getByLabelText('Search Projects')).toHaveValue('Beta');
		expect(projectOrder()).toEqual(['Beta Project']);
		vi.unstubAllGlobals();
	});

	it('offers no print or download for an empty selection', async () => {
		mocks.can.mockReturnValue(true);
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole('table');
		await user.type(screen.getByLabelText('Search Projects'), 'no match');

		expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled();
		expect(
			screen.getByRole('button', { name: 'Download Excel' })
		).toBeDisabled();
	});
});

function projectOrder(): string[] {
	const table = screen.getByRole('table');
	return within(table)
		.getAllByRole('rowheader')
		.map((header) => header.textContent ?? '')
		.filter((text) => !text.startsWith('Total'))
		.map((text) => text.replace(/\s*PRJ-\S+$/, ''));
}
