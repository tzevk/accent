// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import TimesheetGrid, {
	type TimesheetGridData,
	type TsDay,
	type TsEmployee,
	type TsExternal,
} from './timesheet-grid';

vi.mock('next/image', () => ({ default: () => <img alt="" /> }));

const MONTH = '2026-09';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function day(date: string, overrides: Partial<TsDay> = {}): TsDay {
	const weekday = WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
	const weeklyOff = weekday === 'Sun';
	return {
		date,
		day: Number(date.slice(-2)),
		weekday,
		status: null,
		leave_days: 0,
		overtime_hours: 0,
		is_weekly_off: weeklyOff,
		is_holiday: false,
		holiday_name: null,
		hours: 0,
		day_type: weeklyOff ? 'weekly_off' : 'working',
		...overrides,
	};
}

function septemberDays(
	overrides: Record<string, Partial<TsDay>> = {}
): TsDay[] {
	return Array.from({ length: 30 }, (_, index) => {
		const date = `${MONTH}-${String(index + 1).padStart(2, '0')}`;
		return day(date, overrides[date]);
	});
}

const external: TsExternal = {
	user_id: 44,
	name: 'Neha Vendor',
	vendor_id: 7,
	vendor_name: 'Acme Staffing',
};

const employee: TsEmployee = {
	id: 7,
	employee_id: 'EMP-007',
	name: 'Asha Employee',
	department: 'Engineering',
	position: 'Engineer',
	designation: null,
};

function externalData(
	overrides: Partial<TimesheetGridData> = {}
): TimesheetGridData {
	return {
		subject_kind: 'external',
		external,
		employee: null,
		month: MONTH,
		year: 2026,
		month_label: 'September 2026',
		days: septemberDays(),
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
		...overrides,
	};
}

describe('TimesheetGrid for an External Team Member', () => {
	it('labels the external header with Member Type, Member Name, Vendor and Team Role', () => {
		render(<TimesheetGrid data={externalData()} />);

		const header = screen.getByText('Member Type').parentElement;
		expect(header).toHaveTextContent('Member Type');
		expect(header).toHaveTextContent('Member Name');
		expect(header).toHaveTextContent('Vendor');
		expect(header).toHaveTextContent('Team Role');
		expect(header).toHaveTextContent('External');
		expect(header).toHaveTextContent('Neha Vendor');
		expect(header).toHaveTextContent('Acme Staffing');
		expect(header).toHaveTextContent('External Team Member');
		expect(header).not.toHaveTextContent('EMP-');
		expect(screen.queryByText('Employee Code')).toBeNull();
		expect(screen.queryByText('Employee Name')).toBeNull();
		expect(screen.queryByText('Designation')).toBeNull();
		expect(screen.queryByText('Department')).toBeNull();

		const caption = screen.getByRole('table').querySelector('caption');
		expect(caption).toHaveTextContent('Neha Vendor');
		expect(caption).toHaveTextContent('External');
		expect(caption).toHaveTextContent('Acme Staffing');
		expect(caption).toHaveTextContent('September 2026');
	});

	it('renders project Logged Hours with the standard-day regular/overtime split', () => {
		render(<TimesheetGrid data={externalData()} />);
		const table = screen.getByRole('table');

		const projectRow = within(table)
			.getByText('PRJ-EXT')
			.closest('tr') as HTMLElement;
		const projectCells = within(projectRow).getAllByRole('cell');
		// Day 3 logs 9.5h; the grid caps the project cell at 8h (08:00).
		expect(projectCells[3 + 3 - 1]).toHaveTextContent('08:00');
		expect(projectCells[3 + 10 - 1]).toHaveTextContent('02:30');
		expect(projectCells[projectCells.length - 1]).toHaveTextContent('10:30:00');

		const regularCells = within(
			within(table).getByText('Regular Hours').closest('tr') as HTMLElement
		).getAllByRole('cell');
		expect(regularCells[3]).toHaveTextContent('08:00');
		expect(regularCells[10]).toHaveTextContent('02:30');
		expect(regularCells[regularCells.length - 1]).toHaveTextContent('10:30:00');

		const overtimeCells = within(
			within(table).getByText('Overtime Hours').closest('tr') as HTMLElement
		).getAllByRole('cell');
		expect(overtimeCells[3]).toHaveTextContent('01:30');
		expect(overtimeCells[10]).toBeEmptyDOMElement();
		expect(overtimeCells[overtimeCells.length - 1]).toHaveTextContent(
			'1:30:00'
		);

		const totalDailyCells = within(
			within(table)
				.getByText('Total Daily Man-Hours')
				.closest('tr') as HTMLElement
		).getAllByRole('cell');
		expect(totalDailyCells[3]).toHaveTextContent('09:30');
		expect(totalDailyCells[10]).toHaveTextContent('02:30');
		expect(totalDailyCells[totalDailyCells.length - 1]).toHaveTextContent(
			'12:00:00'
		);

		const monthlyCells = within(
			within(table)
				.getByText('Total Monthly Hours')
				.closest('tr') as HTMLElement
		).getAllByRole('cell');
		expect(monthlyCells[monthlyCells.length - 1]).toHaveTextContent('12:00:00');

		expect(screen.getByText('Worked Days: 2')).toBeInTheDocument();
		expect(screen.getByText('Project Hours: 12')).toBeInTheDocument();
	});

	it('shows no attendance status or leave wording for external days', () => {
		render(<TimesheetGrid data={externalData()} />);

		expect(screen.queryByText('LEAVE')).toBeNull();
		expect(screen.queryByText(/Leave/)).toBeNull();
		expect(screen.queryByText(/Absent/)).toBeNull();
	});

	it('renders a zero-hour grid when an external month has no Logged Hours', () => {
		render(
			<TimesheetGrid
				data={externalData({
					projects: [],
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
						worked_days: 0,
					},
					hours: {
						daily: {},
						normal: 0,
						overtime_daily: {},
						overtime: 0,
						total: 0,
						source: 'project',
					},
				})}
			/>
		);

		expect(screen.queryByText('PRJ-EXT')).toBeNull();
		const regular = screen
			.getByText('Regular Hours')
			.closest('tr') as HTMLElement;
		expect(regular).toHaveTextContent('0:00:00');
		const monthly = screen
			.getByText('Total Monthly Hours')
			.closest('tr') as HTMLElement;
		expect(monthly).toHaveTextContent('0:00:00');
		expect(screen.getByText('Worked Days: 0')).toBeInTheDocument();
		expect(screen.getByText('Project Hours: 0')).toBeInTheDocument();
	});
});

describe('TimesheetGrid for an Employee', () => {
	it('keeps the employee code, department, and leave labelling', () => {
		const data: TimesheetGridData = {
			subject_kind: 'employee',
			external: null,
			employee,
			month: MONTH,
			year: 2026,
			month_label: 'September 2026',
			days: septemberDays({
				'2026-09-04': { status: 'P', hours: 8 },
				'2026-09-05': { status: 'PL', leave_days: 1 },
			}),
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
				leave_days: 1,
				standard_hours: 8,
				overtime_hours: 0,
				total_hours: 8,
				worked_days: 1,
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

		render(<TimesheetGrid data={data} employee={employee} />);

		const header = screen.getByText('Employee Code').parentElement;
		expect(header).toHaveTextContent('Employee Code');
		expect(header).toHaveTextContent('Employee Name');
		expect(header).toHaveTextContent('Designation');
		expect(header).toHaveTextContent('Department');
		expect(header).toHaveTextContent('EMP-007');
		expect(header).toHaveTextContent('Engineering');
		expect(screen.queryByText('Member Type')).toBeNull();

		const table = screen.getByRole('table');
		const projectRow = within(table)
			.getByText('PRJ-EMP')
			.closest('tr') as HTMLElement;
		const projectCells = within(projectRow).getAllByRole('cell');
		expect(projectCells[3 + 4 - 1]).toHaveTextContent('08:00');
		// The paid leave day still carries the employee's vertical label.
		expect(projectCells[3 + 5 - 1]).toHaveTextContent('L');
	});
});
