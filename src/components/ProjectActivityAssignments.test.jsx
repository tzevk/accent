// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast, Toaster } from 'react-hot-toast';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';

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

import ProjectActivityAssignments from '@/components/ProjectActivityAssignments';
import { WorkPeriodFields } from '@/components/WorkPeriodFields';

const FIXED_NOW = new Date('2026-12-02T12:00:00Z');
const YESTERDAY = '2026-12-01';
const TODAY = '2026-12-02';
const CURRENT_MONTH = '2026-12';
const CURRENT_MONTH_FROM = '2026-12-01';
const CURRENT_MONTH_TO = '2026-12-31';
const LEGACY_REVISION = 'a'.repeat(64);

const DISCIPLINE_OPTIONS = [
	{
		id: 'd1',
		function_name: 'Mechanical',
		activities: [
			{
				id: 'a1',
				activity_name: 'Fabrication',
				subActivities: [{ id: 's1', name: 'Welding', default_manhours: 8 }],
			},
			{ id: 'a2', activity_name: 'Assembly', subActivities: [] },
		],
	},
];

const PRELOADED_DATA = {
	assignments: [
		{
			project_id: 1,
			id: 'assignment-1',
			project_name: 'Alpha Plant',
			project_code: 'P-001',
			activity_id: 'act-1',
			activity_name: 'Foundation Work',
			discipline: 'Civil',
			default_manhours: 12,
			planned_hours: 8,
			actual_hours: 4,
			status: 'In Progress',
			remarks: 'Assignment remark',
			daily_entries: [
				{
					date: YESTERDAY,
					hours: 2.5,
					qty_done: 4,
					remarks: 'Recorded duration',
				},
			],
		},
	],
	emptyProjects: [
		{ project_id: 3, project_name: 'Gamma Bridge', project_code: 'P-003' },
	],
	accessibleProjects: [],
	documentCounts: { 1: 2 },
};

const OVERNIGHT_PERIOD = {
	id: 'wp-overnight',
	assignmentId: 'assignment-1',
	projectId: 1,
	activityId: 'act-1',
	employeeId: 7,
	userId: 42,
	projectCode: 'P-001',
	projectName: 'Alpha Plant',
	discipline: 'Civil',
	activityName: 'Foundation Work',
	subActivityName: 'Excavation',
	employeeName: 'Test Employee',
	start: '2026-11-30T22:00',
	end: '2026-12-01T02:00',
	quantity: 3,
	dateCompleted: YESTERDAY,
	remarks: 'Overnight work',
	durationSeconds: 14400,
	defaultManhours: 12,
	editable: false,
	deletable: false,
};

const BOUNDARY_PERIOD = {
	...OVERNIGHT_PERIOD,
	id: 'wp-boundary',
	assignmentId: 'assignment-2',
	projectId: 2,
	projectCode: 'P-002',
	projectName: 'Beta Tower',
	activityId: 'act-2',
	activityName: 'Steel Erection',
	subActivityName: '',
	start: '2026-11-29T22:00',
	end: '2026-11-30T02:00',
	quantity: 8,
	dateCompleted: '2026-11-30',
	remarks: 'Sunday to Monday',
	durationSeconds: 14400,
	editable: false,
};

const EDITABLE_PERIOD = {
	...OVERNIGHT_PERIOD,
	id: 'wp-editable',
	start: `${TODAY}T09:00`,
	end: `${TODAY}T11:00`,
	quantity: 1.5,
	dateCompleted: TODAY,
	remarks: 'Today’s work',
	durationSeconds: 7200,
	editable: true,
	deletable: true,
};

function numberValue(value) {
	const number = Number(value);
	return Number.isFinite(number) ? number : 0;
}

function periodHistoryRow(period, overrides = {}) {
	const manhours = numberValue(period.durationSeconds) / 3600;
	const quantity = numberValue(period.quantity);
	return {
		kind: 'period',
		key: `period-${period.id}`,
		period,
		assignmentId: null,
		entryIndex: null,
		revision: null,
		deletable: Boolean(period.deletable),
		entry: null,
		projectId: period.projectId,
		projectCode: period.projectCode || '',
		projectName: period.projectName || '',
		discipline: period.discipline || '',
		activityName: period.activityName || 'Unnamed Activity',
		subActivityName: period.subActivityName ?? '',
		defaultManhours: numberValue(period.defaultManhours),
		start: period.start || '',
		end: period.end || '',
		manhours,
		rangeManhours: manhours,
		quantity,
		rangeQuantity: quantity,
		dateCompleted: period.dateCompleted || '',
		addedOrder: `1${period.id}`,
		remarks: period.remarks || '',
		status: period.status || 'In Progress',
		...overrides,
	};
}

function legacyHistoryRow({
	assignmentId = 'assignment-1',
	entryIndex = 0,
	revision = LEGACY_REVISION,
	entry = {
		date: YESTERDAY,
		hours: 2.5,
		qty_done: 4,
		remarks: 'Recorded duration',
	},
	projectId = 1,
	projectCode = 'P-001',
	projectName = 'Alpha Plant',
	discipline = 'Civil',
	activityName = 'Foundation Work',
	subActivityName = '',
	defaultManhours = 12,
	status = 'In Progress',
	...overrides
} = {}) {
	const manhours = numberValue(entry.hours);
	const quantity = numberValue(entry.qty_done);
	return {
		kind: 'legacy',
		key: `legacy-${assignmentId}-${entryIndex}`,
		period: null,
		assignmentId,
		entryIndex,
		revision,
		deletable: Boolean(revision),
		entry,
		projectId,
		projectCode,
		projectName,
		discipline,
		activityName,
		subActivityName,
		defaultManhours,
		start: '',
		end: '',
		manhours,
		rangeManhours: manhours,
		quantity,
		rangeQuantity: quantity,
		dateCompleted: entry.date || '',
		addedOrder: `0${entry.date || ''}`,
		remarks: entry.remarks || '',
		status,
		...overrides,
	};
}

function historyPayload(rows, overrides = {}) {
	return {
		success: true,
		data: {
			canLog: true,
			readOnly: false,
			today: TODAY,
			rows,
			totalCount: rows.length,
			totalManhours: rows.reduce(
				(total, row) => total + numberValue(row.rangeManhours),
				0
			),
			totalQuantity: rows.reduce(
				(total, row) => total + numberValue(row.rangeQuantity),
				0
			),
			statusOptions: Array.from(
				new Set(rows.map((row) => row.status).filter(Boolean))
			).sort(),
			nextOffset: null,
			...overrides,
		},
	};
}

const DEFAULT_LEGACY_ROW = legacyHistoryRow({
	entry: PRELOADED_DATA.assignments[0].daily_entries[0],
	entryIndex: 0,
});

const DEFAULT_HISTORY_ROWS = [
	periodHistoryRow(OVERNIGHT_PERIOD),
	periodHistoryRow(BOUNDARY_PERIOD),
	DEFAULT_LEGACY_ROW,
];

const DEFAULT_HISTORY = historyPayload(DEFAULT_HISTORY_ROWS, {
	statusOptions: ['Completed', 'In Progress'],
});

function historyRequests() {
	return apiGet.mock.calls
		.filter(([url]) => url === '/api/work-periods')
		.map(([, params]) => params || {});
}

async function expectHistoryRequest(expected) {
	await waitFor(() => {
		const requests = historyRequests();
		expect(requests.length).toBeGreaterThan(0);
		expect(requests[requests.length - 1]).toMatchObject(expected);
	});
}

async function clickAllTime(user) {
	await user.click(await screen.findByRole('button', { name: 'All time' }));
	await waitFor(() => {
		const lastRequest = historyRequests().at(-1);
		expect(lastRequest).toMatchObject({ offset: 0 });
		expect(lastRequest).not.toHaveProperty('from');
		expect(lastRequest).not.toHaveProperty('to');
	});
	return historyRequests().length - 1;
}

function expectNoFromToControls() {
	expect(screen.queryByLabelText('From')).not.toBeInTheDocument();
	expect(screen.queryByLabelText('To')).not.toBeInTheDocument();
}

async function clickThisMonth(user) {
	await user.click(await screen.findByRole('button', { name: 'This month' }));
	await waitFor(() => {
		const lastRequest = historyRequests().at(-1);
		expect(lastRequest).toMatchObject({
			offset: 0,
			from: CURRENT_MONTH_FROM,
			to: CURRENT_MONTH_TO,
		});
	});
	return historyRequests().length - 1;
}

function mockHistory(handler = () => DEFAULT_HISTORY, holidays = []) {
	apiGet.mockImplementation(async (url, params) => {
		if (url === '/api/work-periods') return handler(params);
		if (url === '/api/holiday-calendar') {
			return typeof holidays === 'function'
				? holidays()
				: { success: true, data: holidays };
		}
		if (url === '/api/activity-master/options') {
			return { success: true, data: DISCIPLINE_OPTIONS };
		}
		if (url === '/api/users/42/activity-assignments') {
			return { success: true, data: PRELOADED_DATA };
		}
		throw new Error(`Unexpected request: ${url}`);
	});
}

function markerLabels(labels = ['Saturday', 'Sunday']) {
	return within(activityTable())
		.getAllByRole('row')
		.slice(1)
		.map((row) => row.textContent.trim().split(' · ')[0])
		.filter((text) => labels.includes(text));
}

function renderAssignments({ preloadedData = PRELOADED_DATA, ...props } = {}) {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
			mutations: { retry: false },
		},
	});
	return render(
		<QueryClientProvider client={client}>
			<TooltipProvider>
				<ProjectActivityAssignments
					userId={42}
					preloadedData={preloadedData}
					{...props}
				/>
			</TooltipProvider>
		</QueryClientProvider>
	);
}

async function openAddForm() {
	const user = userEvent.setup();
	await user.click(await screen.findByRole('button', { name: 'Add' }));
	const editor = await screen.findByRole('form', {
		name: 'Work Period editor',
	});
	const table = await within(editor).findByRole('table', {
		name: 'Project activity table',
	});
	expect(editor).toContainElement(table);
	const addRow = within(table).getByLabelText('Project').closest('tr');
	expect(addRow).not.toBeNull();
	for (const label of [
		'Project',
		'Discipline',
		'Activity',
		'Sub Activity',
		'Activity Description',
		'Quantity',
		'Status',
		'Work Date (IST)',
		'Save Work Period',
	]) {
		expect(within(addRow).getByLabelText(label)).toBeVisible();
	}
	for (const name of ['Start Period Pick time', 'End Period Pick time']) {
		expect(within(addRow).getByRole('button', { name })).toBeVisible();
	}
	const workDate = within(addRow).getByLabelText('Work Date (IST)');
	expect(workDate).toHaveAttribute('type', 'date');
	expect(workDate).toBeRequired();
	expect(workDate).toHaveValue(TODAY);
	expect(workDate).toHaveAttribute('max', TODAY);
	expectWorkDatePreview(workDate, TODAY, '02/12/2026');
	expect(
		within(addRow).queryByLabelText('Work timing')
	).not.toBeInTheDocument();
	expect(
		within(addRow).queryByLabelText('Date Completed')
	).not.toBeInTheDocument();
	expect(within(addRow).queryByLabelText('Start Period Date')).toBeNull();
	expect(within(addRow).queryByLabelText('End Period Date')).toBeNull();
	await waitFor(() =>
		expect(within(table).getByLabelText('Discipline')).not.toBeDisabled()
	);
	return user;
}

async function chooseAssembly(user) {
	await user.selectOptions(screen.getByLabelText('Project'), '1');
	await user.selectOptions(screen.getByLabelText('Discipline'), 'd1');
	await user.selectOptions(screen.getByLabelText('Activity'), 'a2');
}

function activityTable() {
	return screen.getByRole('table', { name: 'Project activity table' });
}

async function expectTotals(manhours, quantity) {
	const label = await screen.findByText(/Total Manhours|Total \(filtered\)/);
	const cells = within(label.closest('tr')).getAllByRole('cell');
	await waitFor(() => {
		expect(cells[1].textContent.trim()).toBe(manhours);
		expect(cells[2].textContent.trim()).toBe(quantity);
	});
}

async function rowContaining(text) {
	const table = await screen.findByRole('table', {
		name: 'Project activity table',
	});
	const row = (await within(table).findByText(text)).closest('tr');
	expect(row).not.toBeNull();
	return row;
}

function periodButton(label, root = screen) {
	return root.getByRole('button', {
		name: new RegExp(`^${label} (?:Pick time|\\d{2}:\\d{2} [AP]M)$`),
	});
}

async function setEndpoint(user, label, hour, minute, meridiem) {
	await user.click(periodButton(label));
	const picker = within(screen.getByRole('dialog', { name: label }));
	for (const [name, option] of [
		['Hour', hour],
		['Minute', minute],
		['AM/PM', meridiem],
	]) {
		await user.click(
			within(picker.getByRole('group', { name })).getByRole('radio', {
				name: option,
			})
		);
	}
	await user.click(picker.getByRole('button', { name: 'OK' }));
}

function expectWorkDatePreview(workDate, iso, preview) {
	expect(workDate).toHaveAttribute('type', 'date');
	expect(workDate).toHaveValue(iso);
	expect(within(workDate.closest('tr')).getByText(preview)).toBeVisible();
}

describe('ProjectActivityAssignments Work Periods', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(FIXED_NOW);
		vi.stubGlobal('IntersectionObserver', undefined);
		apiGet.mockReset();
		apiPost.mockReset();
		apiPut.mockReset();
		apiDelete.mockReset();
		mockHistory();
		apiPost.mockResolvedValue({
			success: true,
			data: { id: 'wp-new' },
			affected_rows: 1,
		});
		apiPut.mockResolvedValue({
			success: true,
			data: { id: EDITABLE_PERIOD.id },
			affected_rows: 1,
		});
		apiDelete.mockResolvedValue({
			success: true,
			data: { id: EDITABLE_PERIOD.id },
			affected_rows: 1,
		});
	});

	afterEach(() => {
		toast.remove();
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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

		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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
		const user = userEvent.setup();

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
		const user = userEvent.setup();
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
		const user = userEvent.setup();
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

		const user = userEvent.setup();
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
