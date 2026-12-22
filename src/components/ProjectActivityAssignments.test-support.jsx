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

import { apiGet, apiPost, apiPut, apiDelete } from '@/lib/api-client';

import ProjectActivityAssignments from '@/components/ProjectActivityAssignments';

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

function setupUser() {
	return userEvent.setup({ delay: null });
}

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
	const user = setupUser();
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
		const radio = within(picker.getByRole('group', { name })).getByRole(
			'radio',
			{ name: option }
		);
		fireEvent.click(radio);
	}
	await user.click(picker.getByRole('button', { name: 'OK' }));
}

function expectWorkDatePreview(workDate, iso, preview) {
	expect(workDate).toHaveAttribute('type', 'date');
	expect(workDate).toHaveValue(iso);
	expect(within(workDate.closest('tr')).getByText(preview)).toBeVisible();
}

export function installWorkPeriodsHooks() {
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
}

export {
	FIXED_NOW,
	YESTERDAY,
	TODAY,
	CURRENT_MONTH,
	CURRENT_MONTH_FROM,
	CURRENT_MONTH_TO,
	LEGACY_REVISION,
	DISCIPLINE_OPTIONS,
	PRELOADED_DATA,
	OVERNIGHT_PERIOD,
	BOUNDARY_PERIOD,
	EDITABLE_PERIOD,
	setupUser,
	numberValue,
	periodHistoryRow,
	legacyHistoryRow,
	historyPayload,
	DEFAULT_LEGACY_ROW,
	DEFAULT_HISTORY_ROWS,
	DEFAULT_HISTORY,
	historyRequests,
	expectHistoryRequest,
	clickAllTime,
	expectNoFromToControls,
	clickThisMonth,
	mockHistory,
	markerLabels,
	renderAssignments,
	openAddForm,
	chooseAssembly,
	activityTable,
	expectTotals,
	rowContaining,
	periodButton,
	setEndpoint,
	expectWorkDatePreview,
};
