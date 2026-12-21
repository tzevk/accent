// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const { apiGet, apiPost, apiPut, apiDelete } = vi.hoisted(() => ({
	apiGet: vi.fn(),
	apiPost: vi.fn(),
	apiPut: vi.fn(),
	apiDelete: vi.fn(),
}));

vi.mock('@/lib/api-client', () => ({ apiGet, apiPost, apiPut, apiDelete }));
vi.mock('next/link', () => ({
	default: ({ href, children, ...props }) => (
		<a href={href} {...props}>
			{children}
		</a>
	),
}));

import {
	BOUNDARY_PERIOD,
	CURRENT_MONTH,
	CURRENT_MONTH_FROM,
	CURRENT_MONTH_TO,
	DEFAULT_HISTORY,
	DEFAULT_LEGACY_ROW,
	EDITABLE_PERIOD,
	OVERNIGHT_PERIOD,
	TODAY,
	activityTable,
	clickAllTime,
	expectHistoryRequest,
	expectNoFromToControls,
	expectTotals,
	historyPayload,
	historyRequests,
	installWorkPeriodsHooks,
	mockHistory,
	periodHistoryRow,
	renderAssignments,
	rowContaining,
	setupUser,
} from './ProjectActivityAssignments.test-support';

describe('ProjectActivityAssignments Work Periods', () => {
	installWorkPeriodsHooks();

	it.each([401, 403])(
		'renders nothing when the API denies access with %s',
		async (status) => {
			apiGet.mockRejectedValue(new Error(`Request failed (${status})`));

			const { container } = renderAssignments({ preloadedData: null });

			await waitFor(() => {
				expect(container).toBeEmptyDOMElement();
			});
		}
	);

	it('opens on the current IST month with its full range, request, and totals', async () => {
		const currentMonthRows = [
			periodHistoryRow(OVERNIGHT_PERIOD),
			DEFAULT_LEGACY_ROW,
		];
		mockHistory((params) =>
			params.from === CURRENT_MONTH_FROM && params.to === CURRENT_MONTH_TO
				? historyPayload(currentMonthRows)
				: DEFAULT_HISTORY
		);
		renderAssignments();

		expect(await screen.findByText('Overnight work')).toBeVisible();
		expect(historyRequests()).toHaveLength(1);
		const initialRequest = historyRequests()[0];
		expect(initialRequest).toEqual({
			history: '1',
			userId: 42,
			offset: 0,
			limit: 50,
			sort: 'due_date',
			direction: 'desc',
			from: CURRENT_MONTH_FROM,
			to: CURRENT_MONTH_TO,
		});
		expect(initialRequest).not.toHaveProperty('week');
		expect(initialRequest).not.toHaveProperty('projectId');
		expect(initialRequest).not.toHaveProperty('month');
		expect(initialRequest).not.toHaveProperty('search');
		expect(initialRequest).not.toHaveProperty('status');

		expect(screen.getByLabelText('Month')).toHaveValue(CURRENT_MONTH);
		expect(screen.getByLabelText('Month')).toHaveAttribute('type', 'month');
		expectNoFromToControls();
		expect(screen.queryByText('December 2026')).not.toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'All time' })).toBeVisible();
		expect(
			screen.queryByRole('button', { name: 'This month' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Clear filters' })
		).not.toBeInTheDocument();

		await expectTotals('6.5', '7');
		expect(screen.getByText('2 activities')).toBeVisible();
	});

	it.each([
		[
			'UTC 18:29 still inside the IST month',
			'2026-12-31T18:29:59Z',
			'2026-12',
			'2026-12-01',
			'2026-12-31',
			'December 2026',
		],
		[
			'UTC 18:30 crossing into a new IST year',
			'2026-12-31T18:30:00Z',
			'2027-01',
			'2027-01-01',
			'2027-01-31',
			'January 2027',
		],
		[
			'leap February',
			'2028-02-29T12:00:00Z',
			'2028-02',
			'2028-02-01',
			'2028-02-29',
			'February 2028',
		],
	])(
		'defaults the month filter to the current IST month: %s',
		async (_, instant, month, from, to, label) => {
			vi.setSystemTime(new Date(instant));
			mockHistory(() => historyPayload([]));
			renderAssignments();

			await expectHistoryRequest({ from, to });
			expect(historyRequests()).toHaveLength(1);
			expect(screen.getByLabelText('Month')).toHaveValue(month);
			expectNoFromToControls();
			expect(screen.queryByText(label)).not.toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'All time' })).toBeVisible();
			expect(
				screen.queryByRole('button', { name: 'This month' })
			).not.toBeInTheDocument();
		}
	);

	it('shows all recorded history with server totals, options, and legacy rows after All time', async () => {
		const user = setupUser();
		renderAssignments();

		expect(await screen.findByText('Overnight work')).toBeVisible();
		await clickAllTime(user);
		const allTimeRequest = historyRequests().at(-1);
		expect(allTimeRequest).toMatchObject({
			history: '1',
			userId: 42,
			offset: 0,
			limit: 50,
			sort: 'due_date',
			direction: 'desc',
		});
		expect(allTimeRequest).not.toHaveProperty('week');
		expect(allTimeRequest).not.toHaveProperty('projectId');
		expect(allTimeRequest).not.toHaveProperty('from');
		expect(allTimeRequest).not.toHaveProperty('to');
		expect(allTimeRequest).not.toHaveProperty('search');
		expect(allTimeRequest).not.toHaveProperty('status');

		expectNoFromToControls();
		expect(screen.getByLabelText('Month')).toHaveValue('');
		expect(screen.getByRole('button', { name: 'This month' })).toBeVisible();
		expect(
			screen.queryByRole('button', { name: 'All time' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Clear filters' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Previous week' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Next week' })
		).not.toBeInTheDocument();
		expect(screen.queryByText('Assigned projects')).not.toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Add' })).toBeVisible();

		await expectTotals('10.5', '15');
		expect(screen.getByText(/3 activities/)).toBeVisible();

		const table = activityTable();
		expect(
			within(table)
				.getAllByRole('columnheader')
				.map((heading) => heading.textContent.trim())
		).toEqual([
			'Project Number',
			'Discipline',
			'Activity',
			'Sub Activity',
			'Activity Description',
			'Default MH',
			'Manhours',
			'Quantity',
			'Start Period',
			'End Period',
			'Date Completed',
			'Status',
			'Actions',
		]);
		expect(
			within(table).getByRole('columnheader', { name: 'Date Completed' })
		).toHaveAttribute('aria-sort', 'descending');
		expect(
			screen.getByRole('textbox', { name: 'Search activities' })
		).toBeInTheDocument();
		const status = screen.getByLabelText('Filter by status');
		expect(status).toBeInTheDocument();
		expect(
			within(status).getByRole('option', { name: 'Completed' })
		).toBeInTheDocument();

		const overnightRow = await rowContaining('Overnight work');
		const overnightCells = within(overnightRow).getAllByRole('cell');
		expect(overnightCells).toHaveLength(13);
		expect(overnightCells[4]).toHaveTextContent('Overnight work');
		expect(overnightCells[6].textContent.trim()).toBe('4');
		expect(overnightCells[7]).toHaveTextContent('3');
		expect(overnightCells[8]).toHaveTextContent('Previous day');
		expect(overnightCells[8]).toHaveTextContent('10:00 PM');
		expect(overnightCells[9]).toHaveTextContent('02:00 AM');
		expect(overnightCells[10]).toHaveTextContent('01 Dec 2026');
		expect(within(overnightRow).queryByText(/Week:/)).not.toBeInTheDocument();
		expect(
			within(overnightRow).queryByText(/Selected:/)
		).not.toBeInTheDocument();

		const boundaryRow = await rowContaining('Sunday to Monday');
		const boundaryCells = within(boundaryRow).getAllByRole('cell');
		expect(boundaryCells[6].textContent.trim()).toBe('4');
		expect(boundaryCells[7].textContent.trim()).toBe('8');

		const legacyRow = await rowContaining('Recorded duration');
		const legacyCells = within(legacyRow).getAllByRole('cell');
		expect(legacyCells[5]).toHaveTextContent('12');
		expect(legacyCells[6].textContent.trim()).toBe('2.5');
		expect(legacyCells[7]).toHaveTextContent('4');
		expect(legacyCells[8].textContent).toBe('');
		expect(legacyCells[9].textContent).toBe('');
		expect(screen.queryByPlaceholderText('Hrs')).not.toBeInTheDocument();
		expect(screen.queryByLabelText('Manhours')).not.toBeInTheDocument();
	});

	it('renders history rows in the server’s order without re-sorting loaded pages', async () => {
		const rows = [
			periodHistoryRow({
				...EDITABLE_PERIOD,
				id: '019aa000-0001-7000-8000-000000000001',
				start: `${TODAY}T07:00`,
				end: `${TODAY}T08:00`,
				remarks: 'Added later',
			}),
			periodHistoryRow({
				...EDITABLE_PERIOD,
				id: '019aa000-0000-7000-8000-000000000001',
				start: `${TODAY}T08:00`,
				end: `${TODAY}T09:00`,
				remarks: 'Added earlier',
			}),
			periodHistoryRow({
				...EDITABLE_PERIOD,
				id: '019aa000-0002-4000-8000-000000000001',
				remarks: 'Later work without a creation time',
			}),
			periodHistoryRow({
				...EDITABLE_PERIOD,
				id: '019aa000-0003-4000-8000-000000000001',
				start: `${TODAY}T06:00`,
				end: `${TODAY}T07:00`,
				remarks: 'Earlier work without a creation time',
			}),
		];
		mockHistory(() => historyPayload(rows));
		renderAssignments();

		await screen.findByText('Added later');
		const rowsInOrder = within(activityTable())
			.getAllByRole('row')
			.slice(1, 5)
			.map((row) => row.textContent);
		expect(rowsInOrder[0]).toContain('Added later');
		expect(rowsInOrder[1]).toContain('Added earlier');
		expect(rowsInOrder[2]).toContain('Later work without a creation time');
		expect(rowsInOrder[3]).toContain('Earlier work without a creation time');
	});

	it('explains sortable and plain columns without changing how sorting works', async () => {
		const user = setupUser();
		renderAssignments();
		const table = await screen.findByRole('table', {
			name: 'Project activity table',
		});
		const start = within(table).getByText('Start Period');
		await user.hover(start);
		expect(await screen.findByRole('tooltip')).toHaveTextContent(
			'When you started work, in Indian Standard Time (IST).'
		);
		await user.unhover(start);
		await waitFor(() =>
			expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
		);
		const header = within(table).getByRole('columnheader', {
			name: 'Manhours',
		});
		const sortButton = within(header).getByRole('button', { name: 'Manhours' });
		const previousHeader = within(table).getByRole('columnheader', {
			name: 'Default MH',
		});
		within(previousHeader).getByRole('button', { name: 'Default MH' }).focus();
		await user.tab();
		expect(sortButton).toHaveFocus();
		expect(await screen.findByRole('tooltip')).toHaveTextContent(
			'Hours worked, calculated from the start and end times for new entries.'
		);
		await user.keyboard('{Escape}');
		await waitFor(() =>
			expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
		);
		await user.keyboard('{Enter}');
		expect(header).toHaveAttribute('aria-sort', 'ascending');
		await expectHistoryRequest({
			sort: 'planned_hours',
			direction: 'asc',
		});
	});

	it('searches all history through the server and keeps global totals', async () => {
		mockHistory((params) => {
			if (params.search === 'Beta') {
				return historyPayload([periodHistoryRow(BOUNDARY_PERIOD)], {
					totalCount: 7,
					totalManhours: 5,
					totalQuantity: 10,
					statusOptions: ['In Progress'],
				});
			}
			if (params.status === 'Completed') {
				return historyPayload(
					[
						periodHistoryRow({
							...OVERNIGHT_PERIOD,
							remarks: 'Completed work',
							status: 'Completed',
						}),
					],
					{
						totalCount: 1,
						totalManhours: 1.5,
						totalQuantity: 2,
						statusOptions: ['Completed'],
					}
				);
			}
			return DEFAULT_HISTORY;
		});
		const user = setupUser();
		renderAssignments();
		await rowContaining('Overnight work');
		await clickAllTime(user);

		const search = screen.getByRole('textbox', { name: 'Search activities' });
		await user.type(search, 'Beta');
		await expectHistoryRequest({ search: 'Beta', offset: 0 });
		expect(historyRequests().at(-1)).not.toHaveProperty('from');
		expect(historyRequests().at(-1)).not.toHaveProperty('to');
		expect(await screen.findByText('Steel Erection')).toBeVisible();
		expect(screen.queryByText('Foundation Work')).not.toBeInTheDocument();
		expect(screen.queryByText('Recorded duration')).not.toBeInTheDocument();
		await expectTotals('5', '10');
		expect(screen.getByText(/7 activities/)).toBeVisible();

		await user.clear(search);
		expect(await screen.findByText('Overnight work')).toBeVisible();
		await user.selectOptions(
			screen.getByLabelText('Filter by status'),
			'Completed'
		);
		await expectHistoryRequest({ status: 'Completed', offset: 0 });
		expect(await screen.findByText('Completed work')).toBeVisible();
		expect(screen.queryByText('Overnight work')).not.toBeInTheDocument();
		expect(screen.queryByText('Steel Erection')).not.toBeInTheDocument();
		await expectTotals('1.5', '2');
	});

	it('sends column sorting to history and resets to Date Completed sorting on Clear filters', async () => {
		const lowHours = periodHistoryRow({
			...OVERNIGHT_PERIOD,
			id: 'wp-low-hours',
			remarks: 'Low hours work',
			durationSeconds: 3600,
		});
		const highHours = periodHistoryRow({
			...OVERNIGHT_PERIOD,
			id: 'wp-high-hours',
			remarks: 'High hours work',
			durationSeconds: 14400,
		});
		mockHistory((params) => {
			if (params.sort === 'planned_hours' && params.direction === 'asc') {
				return historyPayload([lowHours, highHours]);
			}
			if (params.sort === 'planned_hours' && params.direction === 'desc') {
				return historyPayload([highHours, lowHours]);
			}
			return DEFAULT_HISTORY;
		});
		const user = setupUser();
		renderAssignments();
		await rowContaining('Overnight work');
		expect(screen.getByLabelText('Month')).toHaveValue(CURRENT_MONTH);
		expectNoFromToControls();
		expect(
			screen.queryByRole('button', { name: 'Clear filters' })
		).not.toBeInTheDocument();

		await user.click(screen.getByRole('button', { name: 'Manhours' }));
		await expectHistoryRequest({
			sort: 'planned_hours',
			direction: 'asc',
			offset: 0,
			from: CURRENT_MONTH_FROM,
			to: CURRENT_MONTH_TO,
		});
		expect(await screen.findByText('Low hours work')).toBeVisible();
		expect(within(activityTable()).getAllByRole('row')[1]).toHaveTextContent(
			'Low hours work'
		);
		expect(
			screen.getByRole('columnheader', { name: 'Manhours' })
		).toHaveAttribute('aria-sort', 'ascending');

		await user.click(screen.getByRole('button', { name: 'Manhours' }));
		await expectHistoryRequest({
			sort: 'planned_hours',
			direction: 'desc',
			offset: 0,
			from: CURRENT_MONTH_FROM,
			to: CURRENT_MONTH_TO,
		});
		await waitFor(() =>
			expect(within(activityTable()).getAllByRole('row')[1]).toHaveTextContent(
				'High hours work'
			)
		);
		expect(
			screen.getByRole('columnheader', { name: 'Manhours' })
		).toHaveAttribute('aria-sort', 'descending');
		expect(screen.getByRole('button', { name: 'Clear filters' })).toBeVisible();

		await user.click(screen.getByRole('button', { name: 'Clear filters' }));
		await rowContaining('Overnight work');
		await waitFor(() => {
			const lastRequest = historyRequests()[historyRequests().length - 1];
			expect(lastRequest).toMatchObject({
				sort: 'due_date',
				direction: 'desc',
				offset: 0,
			});
			expect(lastRequest).not.toHaveProperty('from');
			expect(lastRequest).not.toHaveProperty('to');
			expect(lastRequest).not.toHaveProperty('search');
			expect(lastRequest).not.toHaveProperty('status');
		});
		expect(
			screen.getByRole('textbox', { name: 'Search activities' })
		).toHaveValue('');
		expect(screen.getByLabelText('Filter by status')).toHaveValue('all');
		expect(screen.getByLabelText('Month')).toHaveValue('');
		expectNoFromToControls();
		expect(screen.getByRole('button', { name: 'This month' })).toBeVisible();
		expect(
			screen.queryByRole('button', { name: 'Clear filters' })
		).not.toBeInTheDocument();
	});

	it('loads older pages through Load more and keeps whole-selection totals', async () => {
		const firstRow = periodHistoryRow({
			...OVERNIGHT_PERIOD,
			id: '019aa100-0000-7000-8000-000000000001',
			remarks: 'All-time first page work',
			start: '2026-10-01T09:00',
			end: '2026-10-01T11:00',
			dateCompleted: '2026-10-01',
			durationSeconds: 7200,
			quantity: 5,
		});
		const secondRow = periodHistoryRow({
			...BOUNDARY_PERIOD,
			id: '019aa100-0001-7000-8000-000000000001',
			remarks: 'All-time second page work',
			start: '2026-09-15T09:00',
			end: '2026-09-15T14:00',
			dateCompleted: '2026-09-15',
			durationSeconds: 18000,
			quantity: 10,
		});
		const page = (rows, nextOffset) =>
			historyPayload(rows, {
				totalCount: 51,
				totalManhours: 41.5,
				totalQuantity: 123,
				statusOptions: ['Completed', 'In Progress'],
				nextOffset,
			});
		mockHistory((params) => {
			if (params.offset === 0) return page([firstRow], 50);
			if (params.offset === 50) return page([secondRow], null);
			throw new Error(`Unexpected history offset: ${JSON.stringify(params)}`);
		});
		const user = setupUser();
		renderAssignments();
		const firstPageRequest = await clickAllTime(user);

		expect(await screen.findByText('All-time first page work')).toBeVisible();
		await expectTotals('41.5', '123');
		expect(screen.getByText(/51 activities/)).toBeVisible();
		expect(
			within(screen.getByLabelText('Filter by status')).getByRole('option', {
				name: 'Completed',
			})
		).toBeInTheDocument();
		const loadMore = screen.getByRole('button', { name: 'Load more' });
		expect(loadMore).toBeVisible();
		expect(
			historyRequests()
				.slice(firstPageRequest)
				.map((request) => request.offset)
		).toEqual([0]);

		await user.click(loadMore);

		expect(await screen.findByText('All-time second page work')).toBeVisible();
		expect(screen.getByText('All-time first page work')).toBeVisible();
		await expectTotals('41.5', '123');
		await waitFor(() =>
			expect(
				historyRequests()
					.slice(firstPageRequest)
					.map((request) => request.offset)
			).toEqual([0, 50])
		);
		expect(
			screen.queryByRole('button', { name: 'Load more' })
		).not.toBeInTheDocument();
	});

	it('automatically loads the next page when the sentinel enters the viewport and keeps Load more as a fallback', async () => {
		const firstRow = periodHistoryRow({
			...OVERNIGHT_PERIOD,
			id: 'wp-auto-1',
			remarks: 'Auto first page work',
		});
		const secondRow = periodHistoryRow({
			...BOUNDARY_PERIOD,
			id: 'wp-auto-2',
			remarks: 'Auto second page work',
		});
		const thirdRow = periodHistoryRow({
			...BOUNDARY_PERIOD,
			id: 'wp-auto-3',
			remarks: 'Auto third page work',
		});
		const page = (rows, nextOffset) =>
			historyPayload(rows, {
				totalCount: 3,
				totalManhours: 12,
				totalQuantity: 14,
				nextOffset,
			});
		mockHistory((params) => {
			if (params.offset === 0) return page([firstRow], 50);
			if (params.offset === 50) return page([secondRow], 100);
			if (params.offset === 100) return page([thirdRow], null);
			throw new Error(`Unexpected history offset: ${JSON.stringify(params)}`);
		});
		let observerCallback;
		class MockIntersectionObserver {
			constructor(callback) {
				observerCallback = callback;
			}
			observe() {}
			unobserve() {}
			disconnect() {}
		}
		vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
		const user = setupUser();
		renderAssignments();
		const firstPageRequest = await clickAllTime(user);

		expect(await screen.findByText('Auto first page work')).toBeVisible();
		expect(screen.getByRole('button', { name: 'Load more' })).toBeVisible();
		await waitFor(() => expect(typeof observerCallback).toBe('function'));

		await act(async () => {
			observerCallback([{ isIntersecting: true }]);
		});

		expect(await screen.findByText('Auto second page work')).toBeVisible();
		await waitFor(() =>
			expect(
				historyRequests()
					.slice(firstPageRequest)
					.map((request) => request.offset)
			).toEqual([0, 50])
		);

		await user.click(screen.getByRole('button', { name: 'Load more' }));
		expect(await screen.findByText('Auto third page work')).toBeVisible();
		await waitFor(() =>
			expect(
				historyRequests()
					.slice(firstPageRequest)
					.map((request) => request.offset)
			).toEqual([0, 50, 100])
		);
	});

	it('keeps loaded rows and totals when the next page fails, then retries without dropping them', async () => {
		const firstRow = periodHistoryRow({
			...OVERNIGHT_PERIOD,
			id: 'wp-first-page',
			remarks: 'First page work',
		});
		const secondRow = periodHistoryRow({
			...BOUNDARY_PERIOD,
			id: 'wp-second-page',
			remarks: 'Second page work',
		});
		let nextPageAttempts = 0;
		mockHistory((params) => {
			if (params.offset === 0) {
				return historyPayload([firstRow], {
					totalCount: 2,
					totalManhours: 10,
					totalQuantity: 2,
					nextOffset: 50,
				});
			}
			if (params.offset === 50) {
				nextPageAttempts += 1;
				if (nextPageAttempts === 1) {
					throw new Error('Older records unavailable.');
				}
				return historyPayload([secondRow], {
					totalCount: 2,
					totalManhours: 12,
					totalQuantity: 3,
					nextOffset: null,
				});
			}
			throw new Error(`Unexpected history offset: ${JSON.stringify(params)}`);
		});
		const user = setupUser();
		renderAssignments();
		const firstPageRequest = await clickAllTime(user);

		await screen.findByText('First page work');
		await expectTotals('10', '2');
		await user.click(screen.getByRole('button', { name: 'Load more' }));
		await waitFor(() => expect(nextPageAttempts).toBe(1));

		const alert = await screen.findByRole('alert');
		expect(alert).toHaveTextContent('Next page of Work Periods could not load');
		expect(alert).toHaveTextContent('Older records unavailable.');
		expect(screen.getByText('First page work')).toBeVisible();
		expect(screen.getAllByText('First page work')).toHaveLength(1);
		expect(screen.queryByText('Second page work')).not.toBeInTheDocument();
		await expectTotals('10', '2');

		await user.click(within(alert).getByRole('button', { name: 'Try again' }));

		expect(await screen.findByText('Second page work')).toBeVisible();
		expect(screen.getByText('First page work')).toBeVisible();
		await waitFor(() =>
			expect(screen.queryByRole('alert')).not.toBeInTheDocument()
		);
		await expectTotals('12', '3');
		await waitFor(() =>
			expect(
				historyRequests()
					.slice(firstPageRequest)
					.map((request) => request.offset)
			).toEqual([0, 50, 50])
		);
	});
});
