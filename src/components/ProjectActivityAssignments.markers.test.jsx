// @vitest-environment jsdom
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from '@testing-library/react';
import { Toaster } from 'react-hot-toast';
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

import { WorkPeriodFields } from '@/components/WorkPeriodFields';

import {
	BOUNDARY_PERIOD,
	DISCIPLINE_OPTIONS,
	EDITABLE_PERIOD,
	OVERNIGHT_PERIOD,
	PRELOADED_DATA,
	TODAY,
	YESTERDAY,
	activityTable,
	chooseAssembly,
	clickAllTime,
	expectHistoryRequest,
	expectNoFromToControls,
	expectWorkDatePreview,
	historyPayload,
	historyRequests,
	installWorkPeriodsHooks,
	legacyHistoryRow,
	markerLabels,
	mockHistory,
	openAddForm,
	periodButton,
	periodHistoryRow,
	renderAssignments,
	rowContaining,
	setEndpoint,
	setupUser,
} from './ProjectActivityAssignments.test-support';

describe('ProjectActivityAssignments Work Periods', () => {
	installWorkPeriodsHooks();

	it.each([
		'This Work Period overlaps another Work Period. Adjust the Start or End.',
		'The end time is later than now (IST). Check the date and time, or save after the work ends.',
	])('shows “%s” in a toast and keeps the rejected draft', async (message) => {
		apiPost.mockRejectedValue(new Error(message));
		vi.stubGlobal('matchMedia', () => ({ matches: false }));
		const { container: notifications } = render(<Toaster />);
		const onSaved = vi.fn();
		window.addEventListener('activity-log-saved', onSaved);
		renderAssignments();
		const user = await openAddForm();
		await chooseAssembly(user);
		await setEndpoint(user, 'Start Period', '09', '00', 'AM');
		await setEndpoint(user, 'End Period', '10', '00', 'AM');
		fireEvent.change(screen.getByLabelText('Quantity'), {
			target: { value: '4' },
		});
		fireEvent.change(screen.getByLabelText('Activity Description'), {
			target: { value: 'Keep this remark' },
		});

		await user.click(screen.getByRole('button', { name: 'Save Work Period' }));

		expect(await within(notifications).findByRole('alert')).toHaveTextContent(
			message
		);
		expect(screen.getAllByRole('alert')).toHaveLength(1);
		expect(screen.getByLabelText('Project')).toHaveValue('1');
		expect(screen.getByLabelText('Discipline')).toHaveValue('d1');
		expect(screen.getByLabelText('Activity')).toHaveValue('a2');
		expect(screen.getByLabelText('Sub Activity')).toHaveValue('');
		expect(periodButton('Start Period')).toHaveTextContent('09:00 AM');
		expect(periodButton('End Period')).toHaveTextContent('10:00 AM');
		expect(screen.getByLabelText('Quantity')).toHaveValue(4);
		expect(screen.getByLabelText('Activity Description')).toHaveValue(
			'Keep this remark'
		);
		expect(onSaved).not.toHaveBeenCalled();
		window.removeEventListener('activity-log-saved', onSaved);
	});

	it('marks Sundays and the 2nd and 4th Saturdays, never the 1st, 3rd, or 5th', async () => {
		vi.setSystemTime(new Date('2026-10-31T12:00:00Z'));
		const laterAnchor = periodHistoryRow({
			...EDITABLE_PERIOD,
			id: 'wp-anchor-19',
			start: '2026-10-19T09:00',
			end: '2026-10-19T10:00',
			dateCompleted: '2026-10-19',
			remarks: 'Anchor 19',
		});
		const earlierAnchor = periodHistoryRow({
			...EDITABLE_PERIOD,
			id: 'wp-anchor-01',
			start: '2026-10-01T09:00',
			end: '2026-10-01T10:00',
			dateCompleted: '2026-10-01',
			remarks: 'Anchor 01',
		});
		mockHistory(() => historyPayload([laterAnchor, earlierAnchor]));
		renderAssignments();

		await screen.findByText('Anchor 19');
		expect(markerLabels()).toEqual([
			'Sunday', // 18 October
			'Sunday', // 11 October
			'Saturday', // 10 October, 2nd Saturday
			'Sunday', // 4 October
		]);
	});

	it('names weekday holidays and keeps weekday words for weekend holidays', async () => {
		vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
		mockHistory(
			() => historyPayload([]),
			[
				{ date: '2026-12-25', name: 'Christmas' },
				{ date: '2026-12-06', name: 'Weekend Holiday' },
			]
		);
		renderAssignments();

		await waitFor(() =>
			expect(markerLabels(['Saturday', 'Sunday', 'Christmas'])).toContain(
				'Christmas'
			)
		);
		expect(markerLabels(['Saturday', 'Sunday', 'Christmas'])).toEqual([
			'Sunday', // 27 December
			'Saturday', // 26 December
			'Christmas', // 25 December, a Friday
			'Sunday', // 20 December
			'Sunday', // 13 December
			'Saturday', // 12 December
			'Sunday', // 6 December, a holiday but still Sunday
		]);
		expect(screen.queryByText('Weekend Holiday')).not.toBeInTheDocument();
		expect(screen.getByText('Christmas · 25 Dec 2026')).toBeVisible();
		expect(
			apiGet.mock.calls.filter(([url]) => url === '/api/holiday-calendar')
		).toHaveLength(1);
	});

	it('keeps weekly-off markers when the holiday calendar fails', async () => {
		vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
		const unavailable = () => {
			throw new Error('Holiday calendar unavailable');
		};
		mockHistory(() => historyPayload([]), unavailable);
		renderAssignments();

		await waitFor(() => expect(markerLabels()).toHaveLength(6));
	});

	it('suppresses a marker for a date any loaded row touches', async () => {
		vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
		const overnight = periodHistoryRow({
			...OVERNIGHT_PERIOD,
			id: 'wp-marker-overnight',
			start: '2026-12-12T22:00',
			end: '2026-12-13T02:00',
			dateCompleted: '2026-12-13',
			remarks: 'Overnight marker slice',
		});
		const endsAtMidnight = periodHistoryRow({
			...BOUNDARY_PERIOD,
			id: 'wp-marker-boundary',
			start: '2026-12-19T22:00',
			end: '2026-12-20T00:00',
			dateCompleted: '2026-12-19',
			remarks: 'Ends at midnight',
		});
		const legacySaturday = legacyHistoryRow({
			entryIndex: 3,
			entry: {
				date: '2026-12-26',
				hours: 1,
				qty_done: 2,
				remarks: 'Legacy Saturday',
			},
		});
		const olderAnchor = periodHistoryRow({
			...EDITABLE_PERIOD,
			id: 'wp-marker-anchor',
			start: '2026-12-05T09:00',
			end: '2026-12-05T10:00',
			dateCompleted: '2026-12-05',
			remarks: 'Older anchor',
		});
		mockHistory(() =>
			historyPayload([legacySaturday, endsAtMidnight, overnight, olderAnchor])
		);
		renderAssignments();

		await screen.findByText('Legacy Saturday');
		// 12 and 13 December are covered by the overnight period, 26 December
		// by the legacy row; the midnight end does not cover 20 December.
		expect(markerLabels()).toEqual(['Sunday', 'Sunday']);
		expect(markerLabels(['Saturday'])).toEqual([]);
		expect(screen.getByText('Overnight marker slice')).toBeVisible();
		expect(screen.getByText('Ends at midnight')).toBeVisible();
	});

	it('hides markers while searching, filtering by status, or sorting another column', async () => {
		vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
		mockHistory(() => historyPayload([], { statusOptions: ['Completed'] }));
		const user = setupUser();
		renderAssignments();

		await waitFor(() => expect(markerLabels()).toHaveLength(6));
		const search = screen.getByRole('textbox', { name: 'Search activities' });
		await user.type(search, 'Beta');
		await expectHistoryRequest({ search: 'Beta' });
		await waitFor(() => expect(markerLabels()).toEqual([]));

		await user.clear(search);
		await waitFor(() =>
			expect(historyRequests().at(-1)).not.toHaveProperty('search')
		);
		await waitFor(() => expect(markerLabels()).toHaveLength(6));

		await user.selectOptions(
			screen.getByLabelText('Filter by status'),
			'Completed'
		);
		await expectHistoryRequest({ status: 'Completed' });
		await waitFor(() => expect(markerLabels()).toEqual([]));

		await user.selectOptions(screen.getByLabelText('Filter by status'), 'all');
		await waitFor(() => expect(markerLabels()).toHaveLength(6));
		await user.click(screen.getByRole('button', { name: 'Manhours' }));
		await expectHistoryRequest({ sort: 'planned_hours', direction: 'asc' });
		await waitFor(() => expect(markerLabels()).toEqual([]));

		await user.click(screen.getByRole('button', { name: 'Date Completed' }));
		await expectHistoryRequest({ sort: 'due_date', direction: 'asc' });
		await waitFor(() => expect(markerLabels()).toEqual([]));

		await user.click(screen.getByRole('button', { name: 'Date Completed' }));
		await expectHistoryRequest({ sort: 'due_date', direction: 'desc' });
		await waitFor(() => expect(markerLabels()).toHaveLength(6));
	});

	it('extends older markers as Load more appends pages', async () => {
		vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
		const firstPageRow = periodHistoryRow({
			...EDITABLE_PERIOD,
			id: 'wp-marker-page-1',
			start: '2026-12-20T09:00',
			end: '2026-12-20T10:00',
			dateCompleted: '2026-12-20',
			remarks: 'Marker first page',
		});
		const secondPageRow = periodHistoryRow({
			...EDITABLE_PERIOD,
			id: 'wp-marker-page-2',
			start: '2026-12-12T09:00',
			end: '2026-12-12T10:00',
			dateCompleted: '2026-12-12',
			remarks: 'Marker second page',
		});
		mockHistory((params) =>
			params.offset === 0
				? historyPayload([firstPageRow], { nextOffset: 1, totalCount: 2 })
				: historyPayload([secondPageRow], { nextOffset: null, totalCount: 2 })
		);
		const user = setupUser();
		renderAssignments();

		await screen.findByText('Marker first page');
		await waitFor(() => expect(markerLabels()).toEqual([]));
		await user.click(screen.getByRole('button', { name: 'Load more' }));
		await screen.findByText('Marker second page');
		await expectHistoryRequest({ offset: 1 });
		await waitFor(() => expect(markerLabels()).toEqual(['Sunday']));
		expect(historyRequests().map((params) => params.offset)).toEqual([0, 1]);
	});

	it('keeps the empty state when the current month has no weekly off or holiday', async () => {
		mockHistory(() => historyPayload([]));
		renderAssignments();

		expect(
			await screen.findByText('No work recorded this month.')
		).toBeVisible();
		expect(markerLabels()).toEqual([]);

		const user = setupUser();
		await clickAllTime(user);
		expect(await screen.findByText('No work recorded.')).toBeVisible();
		expect(markerLabels()).toEqual([]);
	});

	it('shows no markers for an empty selected month', async () => {
		vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
		mockHistory(() => historyPayload([]));
		renderAssignments();

		await waitFor(() => expect(markerLabels()).toHaveLength(6));
		fireEvent.change(screen.getByLabelText('Month'), {
			target: { value: '2027-02' },
		});
		expect(screen.getByLabelText('Month')).toHaveValue('2027-02');
		expectNoFromToControls();
		await expectHistoryRequest({ from: '2027-02-01', to: '2027-02-28' });
		expect(
			await screen.findByText('No work recorded this month.')
		).toBeVisible();
		expect(markerLabels()).toEqual([]);
	});

	it('shows External Team Member identity with the vendor name and logs without an Employee link', async () => {
		const externalPeriod = {
			...EDITABLE_PERIOD,
			id: 'wp-external',
			employeeId: null,
			memberKind: 'external',
			vendorName: 'Acme Staffing',
			employeeName: 'Neha Singh',
			remarks: 'External work',
		};
		mockHistory(() =>
			historyPayload(
				[
					periodHistoryRow(externalPeriod, {
						memberKind: 'external',
						vendorName: 'Acme Staffing',
					}),
				],
				{
					workerKind: 'external',
					workerName: 'Neha Singh',
					vendorName: 'Acme Staffing',
				}
			)
		);
		renderAssignments();

		expect(await screen.findByText('External - Acme Staffing')).toBeVisible();
		expect(screen.queryByText(/Neha Singh/)).not.toBeInTheDocument();
		expect(
			screen.queryByText(/link your User Account to an Employee/)
		).not.toBeInTheDocument();
		const row = await rowContaining('External work');
		expect(
			within(row).getByRole('button', {
				name: 'Edit Work Period for Foundation Work',
			})
		).toBeEnabled();

		const user = await openAddForm();
		await chooseAssembly(user);
		await setEndpoint(user, 'Start Period', '09', '00', 'AM');
		await setEndpoint(user, 'End Period', '10', '00', 'AM');
		fireEvent.change(screen.getByLabelText('Activity Description'), {
			target: { value: 'External assembly' },
		});
		await user.click(screen.getByRole('button', { name: 'Save Work Period' }));

		await waitFor(() => {
			expect(apiPost).toHaveBeenCalledWith(
				'/api/work-periods',
				expect.objectContaining({
					projectId: '1',
					remarks: 'External assembly',
				})
			);
		});
		const body = apiPost.mock.calls.at(-1)?.[1];
		expect(body).not.toHaveProperty('employeeId');
		expect(body).not.toHaveProperty('userId');
	});

	it('explains that logging is unavailable when the user is not on any current Project Team', async () => {
		mockHistory(() =>
			historyPayload([], {
				canLog: true,
				noTeam: true,
				workerKind: 'external',
				workerName: 'External Worker',
				vendorName: 'Acme Staffing',
			})
		);
		renderAssignments();

		expect(
			await screen.findByText(/not on any current Project Team/i)
		).toBeVisible();
		expect(
			screen.queryByText(/link your User Account to an Employee/)
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Add' })
		).not.toBeInTheDocument();
	});

	it('keeps a vendor-linked legacy assignment loggable when the server authorizes external work', async () => {
		mockHistory(() =>
			historyPayload(
				[
					legacyHistoryRow({
						entry: {
							date: YESTERDAY,
							hours: 2,
							qty_done: 1,
							remarks: 'Vendor legacy',
						},
						entryIndex: 0,
					}),
				],
				{ canLog: true, workerKind: 'external', vendorName: 'Acme Staffing' }
			)
		);
		renderAssignments();

		const row = await rowContaining('Vendor legacy');
		expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled();
		expect(
			within(row).getByRole('button', {
				name: 'Edit Daily Activity Entry for Foundation Work',
			})
		).toBeEnabled();
	});
});

describe('WorkPeriodFields', () => {
	const value = {
		start: `${TODAY}T09:00`,
		end: `${TODAY}T10:00`,
		quantity: '2.5',
		dateCompleted: TODAY,
		remarks: 'A remark',
	};

	it('keeps explicit calendar dates for the manager editor', () => {
		render(<WorkPeriodFields value={value} onChange={vi.fn()} />);

		expect(screen.getByLabelText('Start (IST)')).toHaveAttribute(
			'type',
			'datetime-local'
		);
		expect(screen.getByLabelText('Start (IST)')).toHaveValue(value.start);
		expect(screen.getByLabelText('End (IST)')).toHaveAttribute(
			'type',
			'datetime-local'
		);
		expect(screen.getByLabelText('End (IST)')).toHaveValue(value.end);
		expect(screen.getByLabelText('Date Completed')).toHaveValue(TODAY);
	});

	it('emits the complete controlled value when any shared field changes', () => {
		const onChange = vi.fn();
		render(<WorkPeriodFields value={value} onChange={onChange} />);

		fireEvent.change(screen.getByLabelText('Start (IST)'), {
			target: { value: '2026-12-01T22:00' },
		});
		expect(onChange).toHaveBeenCalledWith({
			...value,
			start: '2026-12-01T22:00',
		});
		fireEvent.change(screen.getByLabelText('End (IST)'), {
			target: { value: `${TODAY}T03:00` },
		});
		expect(onChange).toHaveBeenLastCalledWith({
			...value,
			end: `${TODAY}T03:00`,
		});
		fireEvent.change(screen.getByLabelText('Quantity'), {
			target: { value: '3' },
		});
		expect(onChange).toHaveBeenCalledWith({ ...value, quantity: '3' });
		fireEvent.change(screen.getByLabelText('Remarks'), {
			target: { value: 'Updated remark' },
		});
		expect(onChange).toHaveBeenLastCalledWith({
			...value,
			remarks: 'Updated remark',
		});
	});

	it('disables every shared field while a mutation is pending', () => {
		render(<WorkPeriodFields value={value} onChange={vi.fn()} disabled />);

		for (const label of [
			'Start (IST)',
			'End (IST)',
			'Quantity',
			'Date Completed',
			'Remarks',
		]) {
			expect(screen.getByLabelText(label)).toBeDisabled();
		}
	});
});
