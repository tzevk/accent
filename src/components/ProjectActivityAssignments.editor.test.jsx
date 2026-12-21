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

	it('keeps the Project shell usable when the Work Period read fails', async () => {
		apiGet.mockImplementation(async (url) => {
			if (url === '/api/work-periods') {
				throw new Error('Work Periods could not load.');
			}
			if (url === '/api/activity-master/options') {
				return { success: true, data: DISCIPLINE_OPTIONS };
			}
			throw new Error(`Unexpected request: ${url}`);
		});
		renderAssignments({
			preloadedData: {
				assignments: [],
				emptyProjects: PRELOADED_DATA.emptyProjects,
				accessibleProjects: [],
				documentCounts: {},
			},
		});

		const alert = await screen.findByRole('alert');
		expect(alert).toHaveTextContent(/Work Periods could not load/);
		expect(
			within(alert).getByRole('button', { name: 'Try again' })
		).toBeInTheDocument();
		expect(screen.getByLabelText('Month')).toBeVisible();
		expectNoFromToControls();
		expect(screen.getByRole('button', { name: 'All time' })).toBeVisible();
		expect(
			screen.getByRole('textbox', { name: 'Search activities' })
		).toBeVisible();
		expect(
			screen.queryByRole('link', { name: /Open documents for/ })
		).not.toBeInTheDocument();
	});

	it('deletes an older Work Period when it is deletable, after confirmation', async () => {
		const olderPeriod = {
			...OVERNIGHT_PERIOD,
			id: 'wp-older-deletable',
			remarks: 'Older deletable work',
			deletable: true,
		};
		let historyCalls = 0;
		mockHistory(() => {
			historyCalls += 1;
			return historyPayload(
				historyCalls === 1 ? [periodHistoryRow(olderPeriod)] : []
			);
		});
		const confirm = vi
			.spyOn(window, 'confirm')
			.mockReturnValueOnce(false)
			.mockReturnValueOnce(true);
		const onSaved = vi.fn();
		window.addEventListener('activity-log-saved', onSaved);
		const user = setupUser();
		renderAssignments();

		const row = await rowContaining('Older deletable work');
		expect(
			within(row).queryByRole('button', {
				name: 'Edit Work Period for Foundation Work',
			})
		).not.toBeInTheDocument();
		const remove = within(row).getByRole('button', {
			name: 'Delete Work Period for Foundation Work',
		});
		expect(remove).toBeEnabled();

		await user.click(remove);
		expect(apiDelete).not.toHaveBeenCalled();
		expect(within(row).getByText('Older deletable work')).toBeInTheDocument();

		await user.click(remove);
		await waitFor(() => {
			expect(apiDelete).toHaveBeenCalledWith('/api/work-periods', {
				id: olderPeriod.id,
				projectId: 1,
			});
		});
		expect(confirm).toHaveBeenNthCalledWith(
			1,
			'Delete this Work Period? It will be removed from Logged Hours; only a database copy is retained for administrators. The Project Activity and its other Work Periods will not be deleted.'
		);
		await waitFor(() => expect(historyCalls).toBe(2));
		await waitFor(() =>
			expect(screen.queryByText('Older deletable work')).not.toBeInTheDocument()
		);
		expect(onSaved).not.toHaveBeenCalled();
		window.removeEventListener('activity-log-saved', onSaved);
	});

	it('deletes only the selected Work Period after confirmation', async () => {
		mockHistory(() => historyPayload([periodHistoryRow(EDITABLE_PERIOD)]));
		vi.spyOn(window, 'confirm').mockReturnValue(true);
		const user = setupUser();
		renderAssignments();

		await user.click(
			await screen.findByRole('button', {
				name: 'Delete Work Period for Foundation Work',
			})
		);

		await waitFor(() => {
			expect(apiDelete).toHaveBeenCalledWith('/api/work-periods', {
				id: EDITABLE_PERIOD.id,
				projectId: 1,
			});
		});
	});

	it('edits a Work Period and status without changing its date', async () => {
		mockHistory(() => historyPayload([periodHistoryRow(EDITABLE_PERIOD)]));
		const onSaved = vi.fn();
		window.addEventListener('activity-log-saved', onSaved);
		const user = setupUser();
		renderAssignments();

		await user.click(
			await screen.findByRole('button', {
				name: 'Edit Work Period for Foundation Work',
			})
		);
		const table = activityTable();
		const editor = screen.getByRole('form', { name: 'Work Period editor' });
		expect(editor).toContainElement(table);
		const editRow = periodButton('Start Period', within(table)).closest('tr');
		expect(periodButton('Start Period', within(editRow))).toHaveTextContent(
			'09:00 AM'
		);
		expect(periodButton('End Period', within(editRow))).toHaveTextContent(
			'11:00 AM'
		);
		expect(
			within(editRow).queryByLabelText('Work timing')
		).not.toBeInTheDocument();
		expect(
			within(editRow).queryByLabelText('Date Completed')
		).not.toBeInTheDocument();
		const workDate = within(editRow).getByLabelText('Work Date (IST)');
		expect(workDate).toBeRequired();
		expect(workDate).toHaveValue(TODAY);
		expectWorkDatePreview(workDate, TODAY, '02/12/2026');
		expect(within(editRow).getByLabelText('Status')).toHaveValue('In Progress');
		await user.selectOptions(
			within(editRow).getByLabelText('Status'),
			'Completed'
		);
		await setEndpoint(user, 'End Period', '12', '00', 'PM');
		fireEvent.change(screen.getByLabelText('Quantity'), {
			target: { value: '2' },
		});
		await user.click(screen.getByRole('button', { name: 'Save Work Period' }));

		await waitFor(() => {
			expect(apiPut).toHaveBeenCalledWith('/api/work-periods', {
				id: EDITABLE_PERIOD.id,
				projectId: 1,
				start: `${TODAY}T09:00`,
				end: `${TODAY}T12:00`,
				quantity: 2,
				dateCompleted: TODAY,
				remarks: 'Today’s work',
				status: 'Completed',
			});
		});
		await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
		window.removeEventListener('activity-log-saved', onSaved);
	});

	it('edits an older Work Period on a newly chosen date', async () => {
		const olderPeriod = {
			...EDITABLE_PERIOD,
			id: 'wp-older-editable',
			start: '2026-11-25T09:00',
			end: '2026-11-25T11:00',
			dateCompleted: '2026-11-25',
			remarks: 'Older editable work',
			editable: true,
			deletable: true,
		};
		mockHistory(() => historyPayload([periodHistoryRow(olderPeriod)]));
		const user = setupUser();
		renderAssignments();
		await clickAllTime(user);

		await user.click(
			await screen.findByRole('button', {
				name: 'Edit Work Period for Foundation Work',
			})
		);
		const workDate = screen.getByLabelText('Work Date (IST)');
		expect(workDate).toHaveValue('2026-11-25');
		expectWorkDatePreview(workDate, '2026-11-25', '25/11/2026');
		fireEvent.change(workDate, {
			target: { value: '2026-01-05' },
		});
		expect(screen.queryAllByText('25/11/2026', { exact: false })).toHaveLength(
			0
		);
		expectWorkDatePreview(
			screen.getByLabelText('Work Date (IST)'),
			'2026-01-05',
			'05/01/2026'
		);
		await setEndpoint(user, 'End Period', '12', '00', 'PM');
		fireEvent.change(screen.getByLabelText('Quantity'), {
			target: { value: '2' },
		});

		await user.click(screen.getByRole('button', { name: 'Save Work Period' }));

		await waitFor(() => {
			expect(apiPut).toHaveBeenCalledWith('/api/work-periods', {
				id: 'wp-older-editable',
				projectId: 1,
				start: '2026-01-05T09:00',
				end: '2026-01-05T12:00',
				quantity: 2,
				dateCompleted: '2026-01-05',
				remarks: 'Older editable work',
			});
		});
	});

	it('keeps an overnight start one day before the newly chosen date', async () => {
		const overnightEditable = {
			...OVERNIGHT_PERIOD,
			start: `${YESTERDAY}T22:00`,
			end: `${TODAY}T02:00`,
			dateCompleted: TODAY,
			remarks: 'Overnight editable',
			editable: true,
			deletable: true,
		};
		mockHistory(() => historyPayload([periodHistoryRow(overnightEditable)]));
		const user = setupUser();
		renderAssignments();

		await user.click(
			await screen.findByRole('button', {
				name: 'Edit Work Period for Foundation Work',
			})
		);
		const table = activityTable();
		const editRow = periodButton('Start Period', within(table)).closest('tr');
		const workDate = within(editRow).getByLabelText('Work Date (IST)');
		expect(workDate).toHaveValue(TODAY);
		expectWorkDatePreview(workDate, TODAY, '02/12/2026');
		expect(within(editRow).getByText('Previous day')).toBeVisible();
		fireEvent.change(workDate, {
			target: { value: '2026-11-29' },
		});
		expect(within(editRow).getByText('Previous day')).toBeVisible();
		expectWorkDatePreview(
			within(editRow).getByLabelText('Work Date (IST)'),
			'2026-11-29',
			'29/11/2026'
		);

		await user.click(screen.getByRole('button', { name: 'Save Work Period' }));

		await waitFor(() => {
			expect(apiPut).toHaveBeenCalledWith('/api/work-periods', {
				id: OVERNIGHT_PERIOD.id,
				projectId: 1,
				start: '2026-11-28T22:00',
				end: '2026-11-29T02:00',
				quantity: 3,
				dateCompleted: '2026-11-29',
				remarks: 'Overnight editable',
			});
		});
	});

	it('keeps both worked dates when the quantity date is credited later', async () => {
		const creditedPeriod = {
			...EDITABLE_PERIOD,
			id: 'wp-credited-later',
			start: '2026-11-20T09:00',
			end: '2026-11-20T11:00',
			dateCompleted: '2026-11-25',
			remarks: 'Credited later',
			editable: true,
			deletable: true,
		};
		mockHistory(() => historyPayload([periodHistoryRow(creditedPeriod)]));
		const user = setupUser();
		renderAssignments();
		await clickAllTime(user);

		await user.click(
			await screen.findByRole('button', {
				name: 'Edit Work Period for Foundation Work',
			})
		);
		const table = activityTable();
		const editRow = periodButton('Start Period', within(table)).closest('tr');
		const workDate = within(editRow).getByLabelText('Work Date (IST)');
		expect(workDate).toHaveValue('2026-11-25');
		expectWorkDatePreview(workDate, '2026-11-25', '25/11/2026');
		expect(within(editRow).getAllByText(/20 Nov 2026/)).toHaveLength(2);
		fireEvent.change(workDate, {
			target: { value: '2026-11-26' },
		});
		expect(within(editRow).getAllByText(/21 Nov 2026/)).toHaveLength(2);
		expectWorkDatePreview(
			within(editRow).getByLabelText('Work Date (IST)'),
			'2026-11-26',
			'26/11/2026'
		);

		await user.click(screen.getByRole('button', { name: 'Save Work Period' }));

		await waitFor(() => {
			expect(apiPut).toHaveBeenCalledWith('/api/work-periods', {
				id: 'wp-credited-later',
				projectId: 1,
				start: '2026-11-21T09:00',
				end: '2026-11-21T11:00',
				quantity: 1.5,
				dateCompleted: '2026-11-26',
				remarks: 'Credited later',
			});
		});
	});

	it('shows a not-editable lock for Work Periods the server disallows', async () => {
		renderAssignments();

		const row = await rowContaining('Overnight work');
		expect(
			within(row).queryByRole('button', {
				name: 'Edit Work Period for Foundation Work',
			})
		).not.toBeInTheDocument();
		expect(
			within(row).queryByRole('button', {
				name: 'Delete Work Period for Foundation Work',
			})
		).not.toBeInTheDocument();
		const lock = within(row).getByRole('button', {
			name: 'Not editable for Foundation Work',
		});
		expect(lock).toBeDisabled();
		expect(lock).toHaveAttribute('title', 'Not editable');
	});

	it('requires a real sub-activity only when the selected Activity has children', async () => {
		renderAssignments();
		const user = await openAddForm();
		await user.selectOptions(screen.getByLabelText('Project'), '1');
		await user.selectOptions(screen.getByLabelText('Discipline'), 'd1');
		await user.selectOptions(screen.getByLabelText('Activity'), 'a1');
		expect(screen.getByLabelText('Sub Activity')).toBeRequired();
		expect(
			within(screen.getByLabelText('Sub Activity')).queryByRole('option', {
				name: 'No sub-activity',
			})
		).not.toBeInTheDocument();
		await user.selectOptions(screen.getByLabelText('Sub Activity'), 's1');
		expect(screen.getByLabelText('Default MH')).toHaveValue('8');

		await user.selectOptions(screen.getByLabelText('Activity'), 'a2');
		expect(screen.getByDisplayValue('No sub-activity')).toBeInTheDocument();
	});

	it('saves a Work Period with the employee-reported status', async () => {
		const onSaved = vi.fn();
		window.addEventListener('activity-log-saved', onSaved);
		renderAssignments();
		const user = await openAddForm();
		await chooseAssembly(user);
		await user.selectOptions(screen.getByLabelText('Status'), 'Completed');
		await setEndpoint(user, 'Start Period', '09', '00', 'AM');
		await setEndpoint(user, 'End Period', '10', '00', 'AM');
		fireEvent.change(screen.getByLabelText('Quantity'), {
			target: { value: '2.5' },
		});
		fireEvent.change(screen.getByLabelText('Activity Description'), {
			target: { value: 'Completed assembly' },
		});

		await user.click(screen.getByRole('button', { name: 'Save Work Period' }));

		await waitFor(() => {
			expect(apiPost).toHaveBeenCalledWith('/api/work-periods', {
				projectId: '1',
				disciplineId: 'd1',
				activityId: 'a2',
				subActivityId: null,
				start: `${TODAY}T09:00`,
				end: `${TODAY}T10:00`,
				quantity: 2.5,
				dateCompleted: TODAY,
				remarks: 'Completed assembly',
				status: 'Completed',
			});
		});
		await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
		expect(onSaved.mock.calls[0][0].detail).toMatchObject({ userId: 42 });
		expect(
			screen.queryByRole('button', { name: 'Save Work Period' })
		).not.toBeInTheDocument();
		window.removeEventListener('activity-log-saved', onSaved);
	});

	it.each([
		['five', '2026-11-27', '27/11/2026'],
		['six', '2026-11-26', '26/11/2026'],
	])(
		'saves a Work Period %s days ago on the chosen IST date',
		async (_, workDate, preview) => {
			renderAssignments();
			const user = await openAddForm();
			await chooseAssembly(user);
			fireEvent.change(screen.getByLabelText('Work Date (IST)'), {
				target: { value: workDate },
			});
			expectWorkDatePreview(
				screen.getByLabelText('Work Date (IST)'),
				workDate,
				preview
			);
			await setEndpoint(user, 'Start Period', '09', '00', 'AM');
			await setEndpoint(user, 'End Period', '10', '30', 'AM');
			fireEvent.change(screen.getByLabelText('Quantity'), {
				target: { value: '3' },
			});
			fireEvent.change(screen.getByLabelText('Activity Description'), {
				target: { value: 'Missed activity' },
			});

			await user.click(
				screen.getByRole('button', { name: 'Save Work Period' })
			);

			await waitFor(() => {
				expect(apiPost).toHaveBeenCalledWith('/api/work-periods', {
					projectId: '1',
					disciplineId: 'd1',
					activityId: 'a2',
					subActivityId: null,
					start: `${workDate}T09:00`,
					end: `${workDate}T10:30`,
					quantity: 3,
					dateCompleted: workDate,
					remarks: 'Missed activity',
				});
			});
		}
	);

	it('rejects a future Work Date and keeps the draft', async () => {
		renderAssignments();
		const user = await openAddForm();
		await chooseAssembly(user);
		await setEndpoint(user, 'Start Period', '09', '00', 'AM');
		await setEndpoint(user, 'End Period', '10', '00', 'AM');
		fireEvent.change(screen.getByLabelText('Activity Description'), {
			target: { value: 'Future work' },
		});
		fireEvent.change(screen.getByLabelText('Work Date (IST)'), {
			target: { value: '2026-12-03' },
		});

		await user.click(screen.getByRole('button', { name: 'Save Work Period' }));

		expect(await screen.findByRole('alert')).toHaveTextContent(
			'Work Date cannot be in the future (IST).'
		);
		expect(apiPost).not.toHaveBeenCalled();
		expect(screen.getByLabelText('Work Date (IST)')).toHaveValue('2026-12-03');
		expectWorkDatePreview(
			screen.getByLabelText('Work Date (IST)'),
			'2026-12-03',
			'03/12/2026'
		);
		expect(screen.getByLabelText('Activity Description')).toHaveValue(
			'Future work'
		);
	});

	it('rejects an earlier end clock on the same date instead of inferring overnight', async () => {
		renderAssignments();
		const user = await openAddForm();
		await chooseAssembly(user);
		await setEndpoint(user, 'Start Period', '10', '00', 'PM');
		await setEndpoint(user, 'End Period', '12', '00', 'AM');
		fireEvent.change(screen.getByLabelText('Activity Description'), {
			target: { value: 'No implicit date rollover' },
		});

		await user.click(screen.getByRole('button', { name: 'Save Work Period' }));

		expect(await screen.findByRole('alert')).toHaveTextContent(
			'End must be after Start.'
		);
		expect(apiPost).not.toHaveBeenCalled();
	});

	it('defaults a new Work Date to the current IST date', async () => {
		renderAssignments();
		await screen.findByText('Overnight work');
		vi.setSystemTime(new Date('2026-12-02T18:30:00Z'));
		const user = setupUser();

		await user.click(screen.getByRole('button', { name: 'Add' }));

		const workDate = screen.getByLabelText('Work Date (IST)');
		expect(workDate).toHaveValue('2026-12-03');
		expect(workDate).toHaveAttribute('max', '2026-12-03');
		expectWorkDatePreview(workDate, '2026-12-03', '03/12/2026');
	});

	it('keeps an open draft on the date it was opened after IST midnight', async () => {
		renderAssignments();
		const user = await openAddForm();
		await chooseAssembly(user);
		await setEndpoint(user, 'Start Period', '09', '00', 'AM');
		await setEndpoint(user, 'End Period', '10', '00', 'AM');
		fireEvent.change(screen.getByLabelText('Activity Description'), {
			target: { value: 'Draft open at midnight' },
		});
		vi.setSystemTime(new Date('2026-12-02T18:30:00Z'));
		expectWorkDatePreview(
			screen.getByLabelText('Work Date (IST)'),
			TODAY,
			'02/12/2026'
		);

		await user.click(screen.getByRole('button', { name: 'Save Work Period' }));

		await waitFor(() => {
			expect(apiPost).toHaveBeenCalledWith('/api/work-periods', {
				projectId: '1',
				disciplineId: 'd1',
				activityId: 'a2',
				subActivityId: null,
				start: `${TODAY}T09:00`,
				end: `${TODAY}T10:00`,
				quantity: 0,
				dateCompleted: TODAY,
				remarks: 'Draft open at midnight',
			});
		});
	});

	it('rejects equal clocks for a new Work Period without calling the API', async () => {
		renderAssignments();
		const user = await openAddForm();
		await chooseAssembly(user);
		await setEndpoint(user, 'Start Period', '09', '00', 'AM');
		await setEndpoint(user, 'End Period', '09', '00', 'AM');

		await user.click(screen.getByRole('button', { name: 'Save Work Period' }));

		expect(await screen.findByRole('alert')).toHaveTextContent(
			'End must be after Start.'
		);
		expect(apiPost).not.toHaveBeenCalled();
	});

	it('asks for a description after a save attempt and keeps the entered times', async () => {
		renderAssignments();
		const user = await openAddForm();
		await chooseAssembly(user);
		await setEndpoint(user, 'Start Period', '09', '00', 'AM');
		await setEndpoint(user, 'End Period', '12', '30', 'PM');
		const description = screen.getByRole('textbox', {
			name: 'Activity Description',
		});
		expect(description).toBeRequired();
		expect(screen.queryByRole('alert')).not.toBeInTheDocument();
		fireEvent.change(description, { target: { value: '   ' } });
		await user.click(screen.getByRole('button', { name: 'Save Work Period' }));

		expect(await screen.findByRole('alert')).toHaveTextContent(
			'Enter an Activity Description.'
		);
		expect(description).toHaveFocus();
		expect(description).toHaveAccessibleDescription(
			'Enter an Activity Description.'
		);
		expect(apiPost).not.toHaveBeenCalled();

		fireEvent.change(description, {
			target: { value: 'Reviewed the drawing.' },
		});
		await user.click(screen.getByRole('button', { name: 'Save Work Period' }));
		await waitFor(() =>
			expect(apiPost).toHaveBeenCalledWith(
				'/api/work-periods',
				expect.objectContaining({
					start: `${TODAY}T09:00`,
					end: `${TODAY}T12:30`,
					remarks: expect.stringContaining('Reviewed the drawing.'),
				})
			)
		);
	});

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
