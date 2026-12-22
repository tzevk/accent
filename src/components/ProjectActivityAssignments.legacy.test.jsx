// @vitest-environment jsdom
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from '@testing-library/react';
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
	DISCIPLINE_OPTIONS,
	EDITABLE_PERIOD,
	FIXED_NOW,
	LEGACY_REVISION,
	OVERNIGHT_PERIOD,
	PRELOADED_DATA,
	TODAY,
	YESTERDAY,
	activityTable,
	clickAllTime,
	clickThisMonth,
	expectHistoryRequest,
	expectNoFromToControls,
	expectTotals,
	historyPayload,
	historyRequests,
	installWorkPeriodsHooks,
	legacyHistoryRow,
	mockHistory,
	openAddForm,
	periodHistoryRow,
	renderAssignments,
	rowContaining,
	setupUser,
} from './ProjectActivityAssignments.test-support';

describe('ProjectActivityAssignments Work Periods', () => {
	installWorkPeriodsHooks();

	it('renders every history row in the selected month', async () => {
		const monthFrom = '2026-11-01';
		const monthTo = '2026-11-30';
		const olderDate = '2026-11-26';
		const olderPeriod = periodHistoryRow({
			...OVERNIGHT_PERIOD,
			id: 'wp-older-range',
			start: `${olderDate}T09:00`,
			end: `${olderDate}T11:00`,
			durationSeconds: 7200,
			dateCompleted: olderDate,
			remarks: 'Older Work Period',
		});
		const olderLegacy = legacyHistoryRow({
			entryIndex: 1,
			entry: { date: olderDate, hours: 8, remarks: 'Older daily entry' },
		});
		const earlyPeriod = periodHistoryRow({
			...EDITABLE_PERIOD,
			id: 'wp-early-month',
			start: '2026-11-02T09:00',
			end: '2026-11-02T11:00',
			dateCompleted: '2026-11-02',
			remarks: 'Early November work',
		});
		const lastDayLegacy = legacyHistoryRow({
			entryIndex: 2,
			entry: {
				date: monthTo,
				hours: 1,
				qty_done: 1,
				remarks: 'Last day entry',
			},
		});
		const selectedRows = [
			olderPeriod,
			olderLegacy,
			periodHistoryRow(BOUNDARY_PERIOD),
			earlyPeriod,
			lastDayLegacy,
		];
		mockHistory((params) =>
			params.from === monthFrom && params.to === monthTo
				? historyPayload(selectedRows, {
						totalCount: 5,
						totalManhours: 17,
						totalQuantity: 13.5,
						statusOptions: ['In Progress'],
					})
				: DEFAULT_HISTORY
		);
		renderAssignments();
		await rowContaining('Overnight work');

		fireEvent.change(screen.getByLabelText('Month'), {
			target: { value: '2026-11' },
		});
		expect(screen.getByLabelText('Month')).toHaveValue('2026-11');
		expectNoFromToControls();
		expect(screen.getByRole('button', { name: 'All time' })).toBeVisible();
		await expectHistoryRequest({ from: monthFrom, to: monthTo });
		const monthRequest = historyRequests()[historyRequests().length - 1];
		expect(monthRequest).not.toHaveProperty('week');
		expect(monthRequest).not.toHaveProperty('month');

		expect(await screen.findByText('Older Work Period')).toBeVisible();
		expect(screen.getByText('Older daily entry')).toBeVisible();
		expect(screen.getAllByText('Sunday to Monday')).toHaveLength(1);
		expect(screen.getByText('Early November work')).toBeVisible();
		expect(screen.getByText('Last day entry')).toBeVisible();
		expect(screen.queryByText('Before range')).not.toBeInTheDocument();
		expect(screen.queryByText('After range')).not.toBeInTheDocument();
		await expectTotals('17', '13.5');
	});

	it('renders server-clipped selected values and whole-selection totals for a selected month', async () => {
		const monthFirstDay = '2026-11-01';
		const clippedOvernight = periodHistoryRow(
			{
				...OVERNIGHT_PERIOD,
				start: '2026-10-31T22:00',
				end: '2026-11-01T02:00',
				dateCompleted: monthFirstDay,
			},
			{
				rangeManhours: 2,
				rangeQuantity: 3,
			}
		);
		const sameDay = periodHistoryRow(
			{
				...OVERNIGHT_PERIOD,
				id: 'wp-same-day',
				remarks: 'Same-day selected work',
				start: `${monthFirstDay}T09:00`,
				end: `${monthFirstDay}T11:00`,
				dateCompleted: monthFirstDay,
				durationSeconds: 7200,
				quantity: 2,
			},
			{ rangeManhours: 2, rangeQuantity: 2 }
		);
		const quantityOnly = periodHistoryRow(
			{
				...OVERNIGHT_PERIOD,
				id: 'wp-quantity-only',
				remarks: 'Quantity-only selected work',
				start: `${monthFirstDay}T09:00`,
				end: `${monthFirstDay}T10:00`,
				dateCompleted: monthFirstDay,
				durationSeconds: 3600,
				quantity: 3,
			},
			{ rangeManhours: 0, rangeQuantity: 3 }
		);
		const nextCompletion = periodHistoryRow(
			{
				...OVERNIGHT_PERIOD,
				id: 'wp-next-completion',
				remarks: 'Next-month completion',
				start: '2026-11-30T23:00',
				end: '2026-12-01T01:00',
				dateCompleted: '2026-12-01',
				durationSeconds: 7200,
				quantity: 1,
			},
			{ rangeManhours: 1, rangeQuantity: 0 }
		);
		mockHistory((params) => {
			if (params.from === '2026-11-01' && params.to === '2026-11-30') {
				return historyPayload(
					[clippedOvernight, sameDay, quantityOnly, nextCompletion],
					{
						totalCount: 6,
						totalManhours: 5,
						totalQuantity: 9,
						statusOptions: ['In Progress'],
					}
				);
			}
			return DEFAULT_HISTORY;
		});
		renderAssignments();
		await rowContaining('Overnight work');

		fireEvent.change(screen.getByLabelText('Month'), {
			target: { value: '2026-11' },
		});
		expect(screen.getByLabelText('Month')).toHaveValue('2026-11');
		expectNoFromToControls();
		await expectHistoryRequest({ from: '2026-11-01', to: '2026-11-30' });
		expect(historyRequests()[historyRequests().length - 1]).not.toHaveProperty(
			'week'
		);
		expect(historyRequests()[historyRequests().length - 1]).not.toHaveProperty(
			'month'
		);
		expect(
			await screen.findByText('Quantity-only selected work')
		).toBeVisible();

		const overnight = await rowContaining('Overnight work');
		expect(within(overnight).getByText('Selected: 2')).toBeInTheDocument();
		expect(
			within(overnight).queryByText('Selected: 3')
		).not.toBeInTheDocument();

		const sameDayRow = await rowContaining('Same-day selected work');
		expect(within(sameDayRow).queryByText(/Selected:/)).not.toBeInTheDocument();

		const quantityOnlyRow = await rowContaining('Quantity-only selected work');
		const quantityCells = within(quantityOnlyRow).getAllByRole('cell');
		expect(quantityCells[6]).toHaveTextContent('Selected: 0');
		expect(quantityCells[7].textContent.trim()).toBe('3');

		const nextCompletionRow = await rowContaining('Next-month completion');
		expect(
			within(nextCompletionRow).getByText('Selected: 1')
		).toBeInTheDocument();
		expect(
			within(nextCompletionRow).getByText('Selected: 0')
		).toBeInTheDocument();
		expect(
			screen.queryByText('Ended at selected boundary')
		).not.toBeInTheDocument();
		await expectTotals('5', '9');
		expect(screen.getByText(/6 activities/)).toBeVisible();
	});

	it('fills inclusive month bounds for leap February and December', async () => {
		const leapRow = periodHistoryRow({
			...EDITABLE_PERIOD,
			id: 'wp-leap',
			start: '2028-02-29T09:00',
			end: '2028-02-29T10:00',
			dateCompleted: '2028-02-29',
			remarks: 'Leap February work',
		});
		const decemberRow = periodHistoryRow({
			...EDITABLE_PERIOD,
			id: 'wp-december',
			start: '2026-12-31T09:00',
			end: '2026-12-31T10:00',
			dateCompleted: '2026-12-31',
			remarks: 'December work',
		});
		mockHistory((params) => {
			if (params.from === '2028-02-01' && params.to === '2028-02-29') {
				return historyPayload([leapRow]);
			}
			if (params.from === '2026-12-01' && params.to === '2026-12-31') {
				return historyPayload([decemberRow]);
			}
			return DEFAULT_HISTORY;
		});
		renderAssignments();
		await screen.findByText('December work');
		const month = screen.getByLabelText('Month');
		expect(month).toHaveValue(CURRENT_MONTH);
		expectNoFromToControls();
		expect(screen.getByRole('button', { name: 'All time' })).toBeVisible();

		fireEvent.change(month, { target: { value: '2028-02' } });
		expect(month).toHaveValue('2028-02');
		expectNoFromToControls();
		await expectHistoryRequest({
			from: '2028-02-01',
			to: '2028-02-29',
		});
		expect(historyRequests()[historyRequests().length - 1]).not.toHaveProperty(
			'month'
		);
		expect(historyRequests()[historyRequests().length - 1]).not.toHaveProperty(
			'week'
		);
		expect(await screen.findByText('Leap February work')).toBeVisible();

		fireEvent.change(month, { target: { value: '2026-12' } });
		expect(month).toHaveValue('2026-12');
		expectNoFromToControls();
		await expectHistoryRequest({
			from: '2026-12-01',
			to: '2026-12-31',
		});
		expect(await screen.findByText('December work')).toBeVisible();

		fireEvent.change(month, { target: { value: '' } });
		expect(month).toHaveValue('');
		expectNoFromToControls();
		expect(screen.getByRole('button', { name: 'This month' })).toBeVisible();
		await waitFor(() => {
			const lastRequest = historyRequests()[historyRequests().length - 1];
			expect(lastRequest).not.toHaveProperty('from');
			expect(lastRequest).not.toHaveProperty('to');
		});
	});

	it('switches between All time and This month and resets every filter with Clear filters', async () => {
		const leapRow = periodHistoryRow({
			...EDITABLE_PERIOD,
			id: 'wp-clear',
			start: '2028-02-29T09:00',
			end: '2028-02-29T10:00',
			dateCompleted: '2028-02-29',
			remarks: 'Clearable work',
		});
		mockHistory((params) => {
			if (params.from === '2028-02-01' && params.to === '2028-02-29') {
				return historyPayload([leapRow], {
					statusOptions: ['Completed', 'In Progress'],
				});
			}
			if (params.search === 'Beta') {
				return historyPayload([periodHistoryRow(BOUNDARY_PERIOD)], {
					totalCount: 7,
					totalManhours: 5,
					totalQuantity: 10,
					statusOptions: ['Completed', 'In Progress'],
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
						statusOptions: ['Completed', 'In Progress'],
					}
				);
			}
			return DEFAULT_HISTORY;
		});
		const user = setupUser();
		renderAssignments();
		await screen.findByText('Overnight work');
		expect(screen.getByLabelText('Month')).toHaveValue(CURRENT_MONTH);
		expectNoFromToControls();
		expect(screen.queryByText('December 2026')).not.toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'All time' })).toBeVisible();
		expect(
			screen.queryByRole('button', { name: 'This month' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Clear filters' })
		).not.toBeInTheDocument();

		fireEvent.change(screen.getByLabelText('Month'), {
			target: { value: '2028-02' },
		});
		await expectHistoryRequest({
			from: '2028-02-01',
			to: '2028-02-29',
		});
		await screen.findByText('Clearable work');
		expect(screen.getByLabelText('Month')).toHaveValue('2028-02');
		expect(
			screen.queryByRole('button', { name: 'Clear filters' })
		).not.toBeInTheDocument();

		await user.click(screen.getByRole('button', { name: 'All time' }));
		expect(screen.getByLabelText('Month')).toHaveValue('');
		expectNoFromToControls();
		expect(screen.getByRole('button', { name: 'This month' })).toBeVisible();
		expect(
			screen.queryByRole('button', { name: 'All time' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Clear filters' })
		).not.toBeInTheDocument();
		await waitFor(() => {
			const lastRequest = historyRequests()[historyRequests().length - 1];
			expect(lastRequest).not.toHaveProperty('from');
			expect(lastRequest).not.toHaveProperty('to');
		});
		await rowContaining('Overnight work');

		await clickThisMonth(user);
		expect(screen.getByLabelText('Month')).toHaveValue(CURRENT_MONTH);
		expectNoFromToControls();
		expect(screen.getByRole('button', { name: 'All time' })).toBeVisible();
		expect(
			screen.queryByRole('button', { name: 'This month' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Clear filters' })
		).not.toBeInTheDocument();
		await rowContaining('Overnight work');

		await user.selectOptions(
			screen.getByLabelText('Filter by status'),
			'Completed'
		);
		await expectHistoryRequest({
			status: 'Completed',
			offset: 0,
			from: CURRENT_MONTH_FROM,
			to: CURRENT_MONTH_TO,
		});
		await user.type(
			screen.getByRole('textbox', { name: 'Search activities' }),
			'Beta'
		);
		await expectHistoryRequest({
			search: 'Beta',
			status: 'Completed',
			offset: 0,
			from: CURRENT_MONTH_FROM,
			to: CURRENT_MONTH_TO,
		});
		await user.click(screen.getByRole('button', { name: 'Manhours' }));
		await expectHistoryRequest({
			sort: 'planned_hours',
			direction: 'asc',
			search: 'Beta',
			status: 'Completed',
			offset: 0,
			from: CURRENT_MONTH_FROM,
			to: CURRENT_MONTH_TO,
		});
		expect(await screen.findByText('Steel Erection')).toBeVisible();
		expect(screen.getByRole('button', { name: 'Clear filters' })).toBeVisible();

		await user.click(screen.getByRole('button', { name: 'Clear filters' }));
		expect(screen.getByLabelText('Month')).toHaveValue('');
		expectNoFromToControls();
		expect(screen.getByRole('button', { name: 'This month' })).toBeVisible();
		expect(
			screen.queryByRole('button', { name: 'All time' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Clear filters' })
		).not.toBeInTheDocument();
		expect(
			screen.getByRole('textbox', { name: 'Search activities' })
		).toHaveValue('');
		expect(screen.getByLabelText('Filter by status')).toHaveValue('all');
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
		expect(await screen.findByText('Overnight work')).toBeVisible();
	});

	it('preserves search, status, and sort when switching dates with All time and This month', async () => {
		mockHistory((params) => {
			if (params.search === 'Beta') {
				return historyPayload([periodHistoryRow(BOUNDARY_PERIOD)], {
					totalCount: 7,
					totalManhours: 5,
					totalQuantity: 10,
					statusOptions: ['Completed', 'In Progress'],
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
						statusOptions: ['Completed', 'In Progress'],
					}
				);
			}
			return DEFAULT_HISTORY;
		});
		const user = setupUser();
		renderAssignments();
		await rowContaining('Overnight work');
		await clickAllTime(user);

		const search = screen.getByRole('textbox', {
			name: 'Search activities',
		});
		await user.type(search, 'Beta');
		await expectHistoryRequest({ search: 'Beta', offset: 0 });
		expect(historyRequests().at(-1)).not.toHaveProperty('from');
		expect(historyRequests().at(-1)).not.toHaveProperty('to');
		expect(await screen.findByText('Steel Erection')).toBeVisible();

		await user.selectOptions(
			screen.getByLabelText('Filter by status'),
			'Completed'
		);
		await expectHistoryRequest({
			search: 'Beta',
			status: 'Completed',
			offset: 0,
		});
		expect(historyRequests().at(-1)).not.toHaveProperty('from');
		expect(historyRequests().at(-1)).not.toHaveProperty('to');

		await user.click(screen.getByRole('button', { name: 'Manhours' }));
		await expectHistoryRequest({
			search: 'Beta',
			status: 'Completed',
			sort: 'planned_hours',
			direction: 'asc',
			offset: 0,
		});
		expect(historyRequests().at(-1)).not.toHaveProperty('from');
		expect(historyRequests().at(-1)).not.toHaveProperty('to');
		expect(
			screen.getByRole('columnheader', { name: 'Manhours' })
		).toHaveAttribute('aria-sort', 'ascending');
		expect(screen.getByRole('button', { name: 'Clear filters' })).toBeVisible();

		await clickThisMonth(user);
		expect(historyRequests().at(-1)).toMatchObject({
			from: CURRENT_MONTH_FROM,
			to: CURRENT_MONTH_TO,
			search: 'Beta',
			status: 'Completed',
			sort: 'planned_hours',
			direction: 'asc',
			offset: 0,
		});
		expect(screen.getByLabelText('Month')).toHaveValue(CURRENT_MONTH);
		expect(search).toHaveValue('Beta');
		expect(screen.getByLabelText('Filter by status')).toHaveValue('Completed');
		expect(
			screen.getByRole('columnheader', { name: 'Manhours' })
		).toHaveAttribute('aria-sort', 'ascending');
		expect(screen.getByRole('button', { name: 'All time' })).toBeVisible();
		expect(await screen.findByText('Steel Erection')).toBeVisible();

		await user.click(screen.getByRole('button', { name: 'All time' }));
		await waitFor(() => {
			const lastRequest = historyRequests().at(-1);
			expect(lastRequest).toMatchObject({
				offset: 0,
				search: 'Beta',
				status: 'Completed',
				sort: 'planned_hours',
				direction: 'asc',
			});
			expect(lastRequest).not.toHaveProperty('from');
			expect(lastRequest).not.toHaveProperty('to');
		});
		expect(screen.getByLabelText('Month')).toHaveValue('');
		expect(search).toHaveValue('Beta');
		expect(screen.getByLabelText('Filter by status')).toHaveValue('Completed');
		expect(
			screen.getByRole('columnheader', { name: 'Manhours' })
		).toHaveAttribute('aria-sort', 'ascending');
		expect(screen.getByRole('button', { name: 'This month' })).toBeVisible();
	});

	it('keeps same-day endpoints time-only when Date Completed is different', async () => {
		mockHistory(() =>
			historyPayload([
				periodHistoryRow({
					...OVERNIGHT_PERIOD,
					start: `${TODAY}T09:00`,
					end: `${TODAY}T11:00`,
					durationSeconds: 7200,
					dateCompleted: YESTERDAY,
					remarks: 'Same-day custom completion',
				}),
			])
		);
		renderAssignments({
			preloadedData: { ...PRELOADED_DATA, assignments: [] },
		});

		const row = await rowContaining('Same-day custom completion');
		const cells = within(row).getAllByRole('cell');
		expect(cells[8]).toHaveTextContent('09:00 AM');
		expect(cells[8]).not.toHaveTextContent('Previous day');
		expect(cells[9]).toHaveTextContent('11:00 AM');
		expect(cells[9]).not.toHaveTextContent('Previous day');
		expect(cells[10]).toHaveTextContent('01 Dec 2026');
	});

	it('preserves Project document links and sends searches to history', async () => {
		mockHistory((params) =>
			params.search === 'Beta'
				? historyPayload([periodHistoryRow(BOUNDARY_PERIOD)], {
						totalCount: 1,
						totalManhours: 4,
						totalQuantity: 8,
					})
				: DEFAULT_HISTORY
		);
		const user = setupUser();
		renderAssignments();

		const alphaLinks = await screen.findAllByRole('link', {
			name: 'Open documents for Alpha Plant',
		});
		expect(alphaLinks.length).toBeGreaterThan(0);
		for (const link of alphaLinks) {
			expect(link).toHaveAttribute('href', '/projects/1?tab=upload_documents');
		}
		await clickAllTime(user);
		expect(
			await screen.findByRole('link', { name: 'Open documents for Beta Tower' })
		).toHaveAttribute('href', '/projects/2?tab=upload_documents');

		await user.type(
			screen.getByRole('textbox', { name: 'Search activities' }),
			'Beta'
		);
		await expectHistoryRequest({ search: 'Beta', offset: 0 });
		expect(await screen.findByText('Steel Erection')).toBeInTheDocument();
		expect(screen.queryByText('Foundation Work')).not.toBeInTheDocument();
		expect(screen.queryByText('Recorded duration')).not.toBeInTheDocument();
		expect(
			screen.getByRole('link', { name: 'Open documents for Beta Tower' })
		).toBeInTheDocument();
	});

	it('removes the empty projects list while keeping project discovery and Add available', async () => {
		mockHistory(() =>
			historyPayload([], {
				totalCount: 0,
				totalManhours: 0,
				totalQuantity: 0,
				statusOptions: [],
			})
		);
		renderAssignments({
			preloadedData: {
				...PRELOADED_DATA,
				assignments: [
					{
						...PRELOADED_DATA.assignments[0],
						daily_entries: [],
						legacy_daily_entries: [],
						qty_completed: 0,
					},
				],
			},
		});

		expect(
			await screen.findByText('No work recorded this month.')
		).toBeVisible();
		expect(screen.queryByText('Assigned projects')).not.toBeInTheDocument();
		expect(
			screen.queryByRole('link', { name: /Open documents for/ })
		).not.toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Add' })).toBeVisible();
		expect(screen.getByText('0 activities')).toBeVisible();

		await openAddForm();
		expect(
			within(screen.getByLabelText('Project')).getByRole('option', {
				name: 'P-001 – Alpha Plant',
			})
		).toBeVisible();
	});

	it('shows legacy history read-only when the User has no Employee link', async () => {
		mockHistory(() =>
			historyPayload(
				[
					legacyHistoryRow({
						entry: {
							date: YESTERDAY,
							hours: 2.5,
							qty_done: 4,
							remarks: 'Legacy without an Employee',
						},
						entryIndex: 0,
						revision: '',
					}),
				],
				{ canLog: false }
			)
		);
		renderAssignments({
			preloadedData: {
				assignments: [],
				emptyProjects: PRELOADED_DATA.emptyProjects,
				accessibleProjects: [],
				documentCounts: {},
			},
		});

		const row = await rowContaining('Legacy without an Employee');
		expect(
			screen.getByText(
				/Ask your manager or support to link your User Account to an Employee/
			)
		).toBeInTheDocument();
		expect(
			within(row).getByRole('link', {
				name: 'Open documents for Alpha Plant',
			})
		).toHaveAttribute('href', '/projects/1?tab=upload_documents');
		expect(
			within(row).getByRole('button', {
				name: 'Historical duration-only log for Foundation Work',
			})
		).toBeDisabled();
		expect(screen.queryByText('Assigned projects')).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Add' })
		).not.toBeInTheDocument();
	});

	it('does not render legacy rows from the preloaded assignment snapshot', async () => {
		mockHistory(() =>
			historyPayload([], {
				totalCount: 0,
				totalManhours: 0,
				totalQuantity: 0,
				statusOptions: [],
			})
		);
		renderAssignments();

		expect(
			await screen.findByText('No work recorded this month.')
		).toBeVisible();
		expect(screen.queryByText('Recorded duration')).not.toBeInTheDocument();
	});

	it('shows monitored Work Periods without logging controls or a link warning', async () => {
		mockHistory(() =>
			historyPayload(
				[
					periodHistoryRow({
						...OVERNIGHT_PERIOD,
						editable: false,
						deletable: true,
					}),
				],
				{ canLog: false, readOnly: true }
			)
		);
		renderAssignments();

		const row = await rowContaining('Overnight work');
		expect(within(row).getByText('10:00 PM')).toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Add' })
		).not.toBeInTheDocument();
		expect(
			within(row).getByRole('button', { name: 'Read only for Foundation Work' })
		).toBeDisabled();
		expect(
			within(row).queryByRole('button', {
				name: 'Delete Work Period for Foundation Work',
			})
		).not.toBeInTheDocument();
		expect(
			screen.queryByText(/link your User Account/)
		).not.toBeInTheDocument();
	});

	it('renders legacy history rows read-only in the same activity table', async () => {
		const legacyRow = legacyHistoryRow({
			entry: {
				date: YESTERDAY,
				hours: 2.5,
				qty_done: 4,
				remarks: 'Recorded duration',
			},
			entryIndex: 0,
			revision: '',
		});
		mockHistory(() => historyPayload([legacyRow]));
		renderAssignments({
			preloadedData: { ...PRELOADED_DATA, assignments: [] },
		});

		const table = await screen.findByRole('table', {
			name: 'Project activity table',
		});
		const row = (await within(table).findByText('Recorded duration')).closest(
			'tr'
		);
		const cells = within(row).getAllByRole('cell');
		expect(cells[6].textContent.trim()).toBe('2.5');
		expect(cells[7]).toHaveTextContent('4');
		expect(cells[8].textContent).toBe('');
		expect(cells[9].textContent).toBe('');
		expect(
			screen.getByText(/Older entries may have no recorded times/)
		).toBeInTheDocument();
		expect(
			within(row).getByRole('button', {
				name: 'Historical duration-only log for Foundation Work',
			})
		).toBeDisabled();
		expect(
			screen.queryByRole('table', { name: 'Historical duration-only logs' })
		).not.toBeInTheDocument();

		const user = setupUser();
		await user.selectOptions(
			screen.getByLabelText('Filter by status'),
			'In Progress'
		);
		await expectHistoryRequest({ status: 'In Progress', offset: 0 });
		await waitFor(() =>
			expect(within(table).getByText('Foundation Work')).toBeInTheDocument()
		);
	});

	it('edits a legacy duration entry inline and submits its revision contract', async () => {
		const originalRow = legacyHistoryRow({
			entryIndex: 1,
			entry: {
				date: YESTERDAY,
				hours: 2.5,
				qty_done: 4,
				remarks: 'Recorded duration',
			},
		});
		const refreshedRow = legacyHistoryRow({
			entryIndex: 1,
			revision: 'b'.repeat(64),
			entry: {
				date: TODAY,
				hours: 3.25,
				qty_done: 6,
				remarks: 'Corrected duration',
			},
		});
		let historyCalls = 0;
		let assignmentCalls = 0;
		apiGet.mockImplementation(async (url) => {
			if (url === '/api/work-periods') {
				historyCalls += 1;
				return historyPayload(
					historyCalls === 1 ? [originalRow] : [refreshedRow]
				);
			}
			if (url === '/api/activity-master/options') {
				return { success: true, data: DISCIPLINE_OPTIONS };
			}
			if (url === '/api/users/42/activity-assignments') {
				assignmentCalls += 1;
				return { success: true, data: PRELOADED_DATA };
			}
			throw new Error(`Unexpected request: ${url}`);
		});
		apiPut.mockResolvedValue({ success: true, data: { id: 'assignment-1' } });
		const user = setupUser();
		renderAssignments({ preloadedData: null });

		const row = await rowContaining('Recorded duration');
		await user.click(
			within(row).getByRole('button', {
				name: 'Edit Daily Activity Entry for Foundation Work',
			})
		);

		const editRow = (await screen.findByLabelText('Entry Date (IST)')).closest(
			'tr'
		);
		expect(editRow).not.toBeNull();
		const entryDate = within(editRow).getByLabelText('Entry Date (IST)');
		expect(entryDate).toBeRequired();
		expect(entryDate).toHaveValue(YESTERDAY);
		expect(within(editRow).getByLabelText('Manhours')).toHaveValue(2.5);
		expect(within(editRow).getByLabelText('Quantity')).toHaveValue(4);
		expect(within(editRow).getByLabelText('Activity Description')).toHaveValue(
			'Recorded duration'
		);
		expect(within(editRow).getAllByText('No times recorded')).toHaveLength(2);
		expect(
			within(editRow).getByRole('link', {
				name: 'Open documents for Alpha Plant',
			})
		).toHaveAttribute('href', '/projects/1?tab=upload_documents');
		expect(within(editRow).getByText('Civil')).toBeInTheDocument();
		expect(within(editRow).getByText('Foundation Work')).toBeInTheDocument();
		expect(within(editRow).getByText('12')).toBeInTheDocument();
		expect(within(editRow).getByText('In Progress')).toBeInTheDocument();

		fireEvent.change(within(editRow).getByLabelText('Entry Date (IST)'), {
			target: { value: TODAY },
		});
		fireEvent.change(within(editRow).getByLabelText('Manhours'), {
			target: { value: '3.25' },
		});
		fireEvent.change(within(editRow).getByLabelText('Quantity'), {
			target: { value: '6' },
		});
		fireEvent.change(within(editRow).getByLabelText('Activity Description'), {
			target: { value: '  Corrected duration  ' },
		});
		await user.click(
			within(editRow).getByRole('button', { name: 'Save Work Period' })
		);

		await waitFor(() => {
			expect(apiPut).toHaveBeenCalledWith('/api/work-periods', {
				kind: 'legacy',
				projectId: 1,
				assignmentId: 'assignment-1',
				entryIndex: 1,
				revision: LEGACY_REVISION,
				date: TODAY,
				hours: 3.25,
				qty_done: 6,
				remarks: 'Corrected duration',
			});
		});
		await waitFor(() =>
			expect(
				screen.queryByLabelText('Entry Date (IST)')
			).not.toBeInTheDocument()
		);
		const refreshed = await rowContaining('Corrected duration');
		const refreshedCells = within(refreshed).getAllByRole('cell');
		expect(refreshedCells[6].textContent.trim()).toBe('3.25');
		expect(refreshedCells[7].textContent.trim()).toBe('6');
		await waitFor(() => expect(historyCalls).toBeGreaterThanOrEqual(2));
		await waitFor(() => expect(assignmentCalls).toBeGreaterThanOrEqual(2));
	});

	it('rejects future, missing, and negative values in the legacy editor', async () => {
		mockHistory(() =>
			historyPayload([
				legacyHistoryRow({
					entryIndex: 1,
					entry: {
						date: YESTERDAY,
						hours: 2.5,
						qty_done: 4,
						remarks: 'Recorded duration',
					},
				}),
			])
		);
		const user = setupUser();
		renderAssignments();

		const row = await rowContaining('Recorded duration');
		await user.click(
			within(row).getByRole('button', {
				name: 'Edit Daily Activity Entry for Foundation Work',
			})
		);
		const editRow = (await screen.findByLabelText('Entry Date (IST)')).closest(
			'tr'
		);
		expect(within(editRow).getByLabelText('Entry Date (IST)')).toHaveAttribute(
			'max',
			TODAY
		);

		fireEvent.change(within(editRow).getByLabelText('Entry Date (IST)'), {
			target: { value: '2026-12-03' },
		});
		await user.click(
			within(editRow).getByRole('button', { name: 'Save Work Period' })
		);
		expect(
			await screen.findByText('Entry Date cannot be in the future (IST).')
		).toBeInTheDocument();
		expect(apiPut).not.toHaveBeenCalled();
		expect(within(editRow).getByLabelText('Entry Date (IST)')).toHaveValue(
			'2026-12-03'
		);

		fireEvent.change(within(editRow).getByLabelText('Entry Date (IST)'), {
			target: { value: '' },
		});
		await user.click(
			within(editRow).getByRole('button', { name: 'Save Work Period' })
		);
		expect(
			await screen.findByText('Choose the Entry Date (IST).')
		).toBeInTheDocument();
		expect(apiPut).not.toHaveBeenCalled();

		fireEvent.change(within(editRow).getByLabelText('Entry Date (IST)'), {
			target: { value: TODAY },
		});
		fireEvent.change(within(editRow).getByLabelText('Manhours'), {
			target: { value: '-1' },
		});
		await user.click(
			within(editRow).getByRole('button', { name: 'Save Work Period' })
		);
		expect(
			await screen.findByText('Manhours cannot be negative.')
		).toBeInTheDocument();
		expect(apiPut).not.toHaveBeenCalled();

		fireEvent.change(within(editRow).getByLabelText('Manhours'), {
			target: { value: '2.5' },
		});
		fireEvent.change(within(editRow).getByLabelText('Quantity'), {
			target: { value: '-2' },
		});
		await user.click(
			within(editRow).getByRole('button', { name: 'Save Work Period' })
		);
		expect(
			await screen.findByText('Quantity cannot be negative.')
		).toBeInTheDocument();
		expect(apiPut).not.toHaveBeenCalled();
		expect(within(editRow).getByLabelText('Manhours')).toHaveValue(2.5);
	});

	it('deletes a legacy entry with its original index and revision, then refreshes history', async () => {
		const deletedEntry = {
			date: TODAY,
			hours: 2.5,
			qty_done: 4,
			remarks: 'Deletable duration',
		};
		const survivorEntry = {
			date: TODAY,
			hours: 1.5,
			remarks: 'Remaining duration',
		};
		// History keys use assignment plus original entry index only, so
		// splicing the array moves the survivor onto the deleted entry's
		// original index and therefore its key.
		const initialRows = [
			legacyHistoryRow({ entryIndex: 1, entry: deletedEntry }),
			legacyHistoryRow({ entryIndex: 2, entry: survivorEntry }),
		];
		const refreshedRows = [
			legacyHistoryRow({
				entryIndex: 1,
				revision: 'b'.repeat(64),
				entry: { ...survivorEntry, remarks: 'Remaining duration refreshed' },
			}),
		];
		let historyCalls = 0;
		mockHistory(() => {
			historyCalls += 1;
			return historyPayload(historyCalls === 1 ? initialRows : refreshedRows);
		});
		const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
		const onSaved = vi.fn();
		window.addEventListener('activity-log-saved', onSaved);
		const user = setupUser();
		renderAssignments();

		const row = await rowContaining('Deletable duration');
		expect(
			within(row).getByRole('button', {
				name: 'Edit Daily Activity Entry for Foundation Work',
			})
		).toBeEnabled();
		const remove = within(row).getByRole('button', {
			name: 'Delete Daily Activity Entry for Foundation Work',
		});
		expect(remove).toBeEnabled();

		await user.click(remove);
		await waitFor(() => {
			expect(apiDelete).toHaveBeenCalledWith('/api/work-periods', {
				kind: 'legacy',
				projectId: 1,
				assignmentId: 'assignment-1',
				entryIndex: 1,
				revision: LEGACY_REVISION,
			});
		});
		expect(confirm).toHaveBeenCalledWith(
			'Delete this Daily Activity Entry? It will be removed from Logged Hours; only a database copy is retained for administrators. The Project Activity and its other entries will not be deleted.'
		);
		await waitFor(() =>
			expect(
				within(activityTable()).queryByText('Deletable duration')
			).not.toBeInTheDocument()
		);

		const refreshedRow = await rowContaining('Remaining duration refreshed');
		expect(refreshedRow).toHaveTextContent('Remaining duration refreshed');
		expect(
			within(activityTable()).queryByText('Deletable duration')
		).not.toBeInTheDocument();
		const refreshedDelete = await within(refreshedRow).findByRole('button', {
			name: 'Delete Daily Activity Entry for Foundation Work',
		});
		await waitFor(() => expect(refreshedDelete).toBeEnabled());

		await user.click(refreshedDelete);
		await waitFor(() => {
			expect(apiDelete).toHaveBeenNthCalledWith(2, '/api/work-periods', {
				kind: 'legacy',
				projectId: 1,
				assignmentId: 'assignment-1',
				entryIndex: 1,
				revision: 'b'.repeat(64),
			});
		});
		expect(onSaved).not.toHaveBeenCalled();
		window.removeEventListener('activity-log-saved', onSaved);
	});

	it('cannot delete a stale legacy entry when the post-delete history refresh fails', async () => {
		const remainingEntry = {
			date: TODAY,
			hours: 1.5,
			remarks: 'Remaining duration',
		};
		const firstRow = legacyHistoryRow({
			entryIndex: 1,
			entry: {
				date: TODAY,
				hours: 2.5,
				qty_done: 4,
				remarks: 'Deletable duration',
			},
		});
		// Legacy rows for one assignment share the revision of its entries
		// array, so the survivor keeps the deleted row's revision until a
		// successful refresh reports the post-delete revision.
		const remainingRow = legacyHistoryRow({
			entryIndex: 3,
			entry: remainingEntry,
		});
		let historyCalls = 0;
		mockHistory(() => {
			historyCalls += 1;
			if (historyCalls === 1) {
				return historyPayload([firstRow, remainingRow]);
			}
			if (historyCalls === 2) {
				throw new Error('History refresh failed.');
			}
			return historyPayload([
				legacyHistoryRow({
					entryIndex: 3,
					revision: 'c'.repeat(64),
					entry: { ...remainingEntry, remarks: 'Remaining duration refreshed' },
				}),
			]);
		});
		vi.spyOn(window, 'confirm').mockReturnValue(true);
		const user = setupUser();
		renderAssignments();

		const firstDelete = await rowContaining('Deletable duration');
		await user.click(
			within(firstDelete).getByRole('button', {
				name: 'Delete Daily Activity Entry for Foundation Work',
			})
		);
		await waitFor(() => expect(historyCalls).toBe(2));
		expect(apiDelete).toHaveBeenCalledTimes(1);
		await waitFor(() =>
			expect(
				within(activityTable()).queryByText('Deletable duration')
			).not.toBeInTheDocument()
		);

		const failure = await screen.findByText(/History refresh failed\./);
		const alert = failure.closest('[role="alert"]');
		expect(alert).not.toBeNull();
		expect(alert).toHaveTextContent(/could not load/i);
		const staleRow = await rowContaining('Remaining duration');
		const staleDelete = within(staleRow).queryByRole('button', {
			name: 'Delete Daily Activity Entry for Foundation Work',
		});
		if (staleDelete) {
			expect(staleDelete).toBeDisabled();
			await user.click(staleDelete);
		}
		expect(
			within(staleRow).queryByRole('button', {
				name: 'Edit Daily Activity Entry for Foundation Work',
			})
		).not.toBeInTheDocument();
		expect(
			within(staleRow).getByRole('button', {
				name: 'Historical duration-only log for Foundation Work',
			})
		).toBeDisabled();
		expect(apiDelete).toHaveBeenCalledTimes(1);
		expect(apiPut).not.toHaveBeenCalled();

		vi.setSystemTime(new Date(FIXED_NOW.getTime() + 1000));
		await user.click(within(alert).getByRole('button', { name: 'Try again' }));
		await waitFor(() =>
			expect(
				screen.queryByText(/History refresh failed\./)
			).not.toBeInTheDocument()
		);
		const refreshedRow = await rowContaining('Remaining duration refreshed');
		await waitFor(() =>
			expect(
				within(refreshedRow).getByRole('button', {
					name: 'Edit Daily Activity Entry for Foundation Work',
				})
			).toBeEnabled()
		);
		await waitFor(() =>
			expect(
				within(refreshedRow).getByRole('button', {
					name: 'Delete Daily Activity Entry for Foundation Work',
				})
			).toBeEnabled()
		);
		await user.click(
			within(refreshedRow).getByRole('button', {
				name: 'Delete Daily Activity Entry for Foundation Work',
			})
		);
		await waitFor(() => {
			expect(apiDelete).toHaveBeenNthCalledWith(2, '/api/work-periods', {
				kind: 'legacy',
				projectId: 1,
				assignmentId: 'assignment-1',
				entryIndex: 3,
				revision: 'c'.repeat(64),
			});
		});
	});

	it('does not offer Edit or Delete on a legacy entry without a server revision', async () => {
		mockHistory(() =>
			historyPayload([legacyHistoryRow({ entryIndex: 1, revision: '' })], {
				readOnly: true,
			})
		);
		renderAssignments();

		const row = await rowContaining('Recorded duration');
		expect(
			within(row).queryByRole('button', {
				name: 'Delete Daily Activity Entry for Foundation Work',
			})
		).not.toBeInTheDocument();
		expect(
			within(row).queryByRole('button', {
				name: 'Edit Daily Activity Entry for Foundation Work',
			})
		).not.toBeInTheDocument();
		expect(
			within(row).getByRole('button', {
				name: 'Historical duration-only log for Foundation Work',
			})
		).toBeDisabled();
	});

	it('edits and deletes a legacy entry without an Employee link when the server authorizes it', async () => {
		mockHistory(() =>
			historyPayload([legacyHistoryRow({ entryIndex: 1 })], {
				canLog: false,
			})
		);
		vi.spyOn(window, 'confirm').mockReturnValue(true);
		const user = setupUser();
		renderAssignments();

		const row = await rowContaining('Recorded duration');
		const edit = within(row).getByRole('button', {
			name: 'Edit Daily Activity Entry for Foundation Work',
		});
		expect(edit).toBeEnabled();
		const remove = within(row).getByRole('button', {
			name: 'Delete Daily Activity Entry for Foundation Work',
		});
		expect(remove).toBeEnabled();

		await user.click(edit);
		const editRow = (await screen.findByLabelText('Entry Date (IST)')).closest(
			'tr'
		);
		expect(within(editRow).getByLabelText('Manhours')).toHaveValue(2.5);
		await user.click(within(editRow).getByRole('button', { name: 'Cancel' }));
		await waitFor(() =>
			expect(
				screen.queryByLabelText('Entry Date (IST)')
			).not.toBeInTheDocument()
		);

		await user.click(
			within(await rowContaining('Recorded duration')).getByRole('button', {
				name: 'Delete Daily Activity Entry for Foundation Work',
			})
		);
		await waitFor(() => {
			expect(apiDelete).toHaveBeenCalledWith('/api/work-periods', {
				kind: 'legacy',
				projectId: 1,
				assignmentId: 'assignment-1',
				entryIndex: 1,
				revision: LEGACY_REVISION,
			});
		});
	});
});
