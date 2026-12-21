// @vitest-environment jsdom
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
	TimesheetGridData,
	TsDay,
	TsEmployee,
	TsExternal,
} from './timesheet-grid';

const mocks = vi.hoisted(() => ({
	apiGet: vi.fn(),
	params: new URLSearchParams(),
	fetch: vi.fn(),
}));

vi.mock('next/navigation', () => ({
	useSearchParams: () => mocks.params,
}));
vi.mock('next/image', () => ({ default: () => <img alt="" /> }));
vi.mock('@/components/Navbar', () => ({ default: () => <nav>Navbar</nav> }));
vi.mock('@/lib/api-client', () => ({ apiGet: mocks.apiGet }));
vi.mock('@/utils/client-rbac', () => ({
	useSessionRBAC: () => ({
		loading: false,
		user: { is_super_admin: false },
		can: (resource: string, permission: string) =>
			resource === 'reports' && permission === 'read',
		RESOURCES: { REPORTS: 'reports', PAYROLL: 'payroll' },
		PERMISSIONS: { READ: 'read', UPDATE: 'update' },
	}),
}));
vi.mock('./time-review-panel', () => ({
	PayrollTimeReviewPanel: ({
		employeeId,
		month,
	}: {
		employeeId: string;
		month: string;
	}) => <div data-testid="payroll-review">{`${employeeId}:${month}`}</div>,
}));
vi.mock('@/components/ui/searchable-select', () => ({
	default: ({
		options,
		value,
		onChange,
		placeholder,
		'aria-label': ariaLabel,
	}: {
		options: { value: string; label: string }[];
		value: string;
		onChange: (value: string) => void;
		placeholder: string;
		'aria-label': string;
	}) => (
		<select
			aria-label={ariaLabel}
			value={value}
			onChange={(event) => onChange(event.target.value)}
		>
			<option value="">{placeholder}</option>
			{options.map((option) => (
				<option key={option.value} value={option.value}>
					{option.label}
				</option>
			))}
		</select>
	),
}));

import TimesheetReportPage from './page';

const MONTH = '2026-09';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const employee: TsEmployee = {
	id: 7,
	employee_id: 'EMP-007',
	name: 'Asha Employee',
	department: 'Engineering',
	position: 'Engineer',
	designation: null,
};

const external: TsExternal = {
	user_id: 44,
	name: 'Neha Vendor',
	vendor_id: 9,
	vendor_name: 'Acme Staffing',
};

function days(overrides: Record<string, Partial<TsDay>> = {}): TsDay[] {
	return Array.from({ length: 30 }, (_, index) => {
		const date = `${MONTH}-${String(index + 1).padStart(2, '0')}`;
		const weekday = WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
		return {
			date,
			day: index + 1,
			weekday,
			status: null,
			leave_days: 0,
			overtime_hours: 0,
			is_weekly_off: weekday === 'Sun',
			is_holiday: false,
			holiday_name: null,
			hours: 0,
			day_type: weekday === 'Sun' ? 'weekly_off' : 'working',
			...overrides[date],
		};
	});
}

function employeeData(): TimesheetGridData {
	return {
		subject_kind: 'employee',
		external: null,
		employee,
		month: MONTH,
		year: 2026,
		month_label: 'September 2026',
		days: days({ '2026-09-04': { status: 'P', hours: 8 } }),
		holidays: [],
		projects: [
			{
				project_id: 10,
				project_code: 'PRJ-EMP',
				project_name: 'Employee Project',
				activity_name: 'Design',
				discipline_name: null,
				status: 'Active',
				estimated_hours: 8,
				actual_hours: 8,
				qty_assigned: 2,
				qty_completed: 1,
				start_date: '2026-09-01',
				due_date: '2026-09-30',
				days: { '2026-09-04': 8 },
				total_hours: 8,
			},
		],
		summary: {
			present_days: 1,
			half_days: 0,
			weekly_offs: 0,
			holidays: 0,
			absent_days: 0,
			leave_days: 0,
			standard_hours: 8,
			overtime_hours: 0,
			total_hours: 8,
			worked_days: 0,
		},
		hours: {
			daily: { '2026-09-04': 8 },
			normal: 8,
			overtime_daily: {},
			overtime: 0,
			total: 8,
			source: 'project',
		},
		settings: { standard_working_hours: 8, half_day_hours: 4 },
	};
}

function externalData(): TimesheetGridData {
	return {
		subject_kind: 'external',
		external,
		employee: null,
		month: MONTH,
		year: 2026,
		month_label: 'September 2026',
		days: days(),
		holidays: [],
		projects: [
			{
				project_id: 9,
				project_code: 'PRJ-EXT',
				project_name: 'External Project',
				activity_name: 'Audit',
				discipline_name: null,
				status: 'Active',
				estimated_hours: 20,
				actual_hours: 12,
				qty_assigned: 5,
				qty_completed: 3,
				start_date: '2026-09-01',
				due_date: '2026-09-30',
				days: { '2026-09-03': 9.5, '2026-09-10': 2.5 },
				total_hours: 12,
			},
		],
		summary: {
			present_days: 0,
			half_days: 0,
			weekly_offs: 0,
			holidays: 0,
			absent_days: 0,
			leave_days: 0,
			standard_hours: 0,
			overtime_hours: 0,
			total_hours: 0,
			worked_days: 2,
		},
		hours: {
			daily: { '2026-09-03': 8, '2026-09-10': 2.5 },
			normal: 10.5,
			overtime_daily: { '2026-09-03': 1.5 },
			overtime: 1.5,
			total: 12,
			source: 'project',
		},
		settings: { standard_working_hours: 8, half_day_hours: 4 },
	};
}

function seedApi(
	meta: {
		employees: TsEmployee[];
		externals: TsExternal[];
		months: string[];
		latest_month: string | null;
	} = {
		employees: [employee],
		externals: [external],
		months: [MONTH],
		latest_month: MONTH,
	}
) {
	const emp = employeeData();
	const ext = externalData();
	mocks.apiGet.mockImplementation((url: string) => {
		if (url === '/api/reports/timesheet-report') {
			return Promise.resolve({ success: true, meta });
		}
		if (url.includes('externalUserId=')) {
			return Promise.resolve({ success: true, data: ext });
		}
		if (url.includes('employee_id=')) {
			return Promise.resolve({ success: true, data: emp });
		}
		return Promise.reject(new Error(`Unexpected API URL: ${url}`));
	});
	return { meta, emp, ext };
}

function renderPage() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<TimesheetReportPage />
		</QueryClientProvider>
	);
}

beforeEach(() => {
	vi.restoreAllMocks();
	vi.resetAllMocks();
	mocks.params = new URLSearchParams();
	vi.stubGlobal('fetch', mocks.fetch);
	Object.defineProperty(URL, 'createObjectURL', {
		configurable: true,
		value: vi.fn(() => 'blob:timesheet'),
	});
	Object.defineProperty(URL, 'revokeObjectURL', {
		configurable: true,
		value: vi.fn(),
	});
	vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

describe('TimesheetReportPage', () => {
	it('lists External Team Members with vendor name and loads their grid by externalUserId', async () => {
		seedApi();
		renderPage();

		await waitFor(() => {
			expect(mocks.apiGet).toHaveBeenCalledWith(
				'/api/reports/timesheet-report'
			);
		});

		const externalOption = await screen.findByRole('option', {
			name: 'External — Neha Vendor (Acme Staffing)',
		});
		const employeeSelect = screen.getByLabelText('Employee');
		expect(externalOption).toBeInTheDocument();
		expect(externalOption).not.toHaveTextContent('EMP-');
		expect(
			within(employeeSelect).getByRole('option', {
				name: 'Asha Employee (EMP-007)',
			})
		).toBeInTheDocument();

		// Employee is the default selection and keeps the payroll review panel.
		await waitFor(() => {
			expect(mocks.apiGet).toHaveBeenCalledWith(
				'/api/reports/timesheet-report?employee_id=7&month=2026-09'
			);
		});
		expect(await screen.findByTestId('payroll-review')).toHaveTextContent(
			'7:2026-09'
		);

		fireEvent.change(employeeSelect, { target: { value: 'external:44' } });

		await waitFor(() => {
			expect(mocks.apiGet).toHaveBeenCalledWith(
				'/api/reports/timesheet-report?externalUserId=44&month=2026-09'
			);
		});
		await screen.findByText('Worked Days: 2');
		expect(screen.getByText('Project Hours: 12')).toBeInTheDocument();
		expect(screen.queryByTestId('payroll-review')).toBeNull();

		const header = screen.getByText('Member Type').parentElement;
		expect(header).toHaveTextContent('External');
		expect(header).toHaveTextContent('Neha Vendor');
		expect(header).toHaveTextContent('Acme Staffing');
		expect(header).not.toHaveTextContent('EMP-');
		expect(screen.queryByText('Employee Code')).toBeNull();
	});

	it('honours ?externalUserId= deep links and never opens payroll review for external', async () => {
		mocks.params = new URLSearchParams(`externalUserId=44&month=${MONTH}`);
		seedApi();
		renderPage();

		await screen.findByText('Worked Days: 2');
		expect(mocks.apiGet).toHaveBeenCalledWith(
			'/api/reports/timesheet-report?externalUserId=44&month=2026-09'
		);
		expect(
			mocks.apiGet.mock.calls.some(([url]) =>
				String(url).includes('employee_id=')
			)
		).toBe(false);
		expect(screen.queryByTestId('payroll-review')).toBeNull();
	});

	it('defaults to an External Team Member when no Employee is available', async () => {
		seedApi({
			employees: [],
			externals: [external],
			months: [MONTH],
			latest_month: MONTH,
		});
		renderPage();

		await screen.findByText('Worked Days: 2');
		expect(mocks.apiGet).toHaveBeenCalledWith(
			'/api/reports/timesheet-report?externalUserId=44&month=2026-09'
		);
		expect(
			screen.queryByText(
				'Select an employee or external team member and month to view their timesheet.'
			)
		).toBeNull();
	});

	it('downloads Excel with externalUserId for an External Team Member', async () => {
		mocks.params = new URLSearchParams(`externalUserId=44&month=${MONTH}`);
		seedApi();
		mocks.fetch.mockResolvedValue({
			ok: true,
			status: 200,
			blob: async () => new Blob(['xlsx']),
			headers: {
				get: () =>
					'attachment; filename="Timesheet_External_NEHA_VENDOR_SEPTEMBER_2026.xlsx"',
			},
		});
		renderPage();

		await screen.findByText('Worked Days: 2');
		fireEvent.click(screen.getByRole('button', { name: /Export Excel/ }));

		await waitFor(() => {
			expect(mocks.fetch).toHaveBeenCalledWith(
				'/api/reports/timesheet-report/download?externalUserId=44&month=2026-09',
				{ credentials: 'include' }
			);
		});
	});

	it('downloads Excel with employee_id for an Employee', async () => {
		mocks.params = new URLSearchParams(`employee_id=7&month=${MONTH}`);
		seedApi();
		mocks.fetch.mockResolvedValue({
			ok: true,
			status: 200,
			blob: async () => new Blob(['xlsx']),
			headers: {
				get: () =>
					'attachment; filename="Timesheet_ASHA_EMPLOYEE_SEPTEMBER_2026.xlsx"',
			},
		});
		renderPage();

		await screen.findByText('PRJ-EMP');
		await screen.findByTestId('payroll-review');
		fireEvent.click(screen.getByRole('button', { name: /Export Excel/ }));

		await waitFor(() => {
			expect(mocks.fetch).toHaveBeenCalledWith(
				'/api/reports/timesheet-report/download?employee_id=7&month=2026-09',
				{ credentials: 'include' }
			);
		});
	});
});
