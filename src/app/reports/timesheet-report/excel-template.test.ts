import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import type { TimesheetData, TsDay, TsEmployee } from './data-source';
import { buildWorkbook, fileBaseForExcel } from './excel-template';

const MONTH = '2026-09';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const external = {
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

function externalData(overrides: Partial<TimesheetData> = {}): TimesheetData {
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

function employeeData(overrides: Partial<TimesheetData> = {}): TimesheetData {
	return {
		subject_kind: 'employee',
		external: null,
		employee,
		month: MONTH,
		year: 2026,
		month_label: 'September 2026',
		days: septemberDays({
			'2026-09-04': { status: 'P', hours: 8 },
			'2026-09-05': { status: 'PL', leave_days: 1 },
			'2026-09-06': { status: 'A' },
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
			absent_days: 1,
			leave_days: 1,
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
		...overrides,
	};
}

function sheet(workbook: ExcelJS.Workbook): ExcelJS.Worksheet {
	const worksheet = workbook.getWorksheet('Monthly Time Sheet');
	if (!worksheet) throw new Error('Monthly Time Sheet worksheet missing');
	return worksheet;
}

function sheetText(worksheet: ExcelJS.Worksheet): string {
	const values: string[] = [];
	worksheet.eachRow((row) => {
		row.eachCell((cell) => {
			if (cell.value !== null && cell.value !== undefined) {
				values.push(String(cell.value));
			}
		});
	});
	return values.join('\n');
}

function rowNumberFor(worksheet: ExcelJS.Worksheet, text: string): number {
	let found = 0;
	worksheet.eachRow((row, rowNumber) => {
		if (found) return;
		row.eachCell((cell) => {
			if (cell.value !== null && String(cell.value) === text) {
				found = rowNumber;
			}
		});
	});
	if (!found) throw new Error(`Row with "${text}" not found`);
	return found;
}

describe('excel-template for an External Team Member', () => {
	it('omits Employee Code, Attendance, and attendance summary counts', () => {
		const worksheet = sheet(buildWorkbook(externalData()));
		const text = sheetText(worksheet);

		expect(text).toContain('Member Name');
		expect(text).toContain('Neha Vendor');
		expect(text).toContain('External');
		expect(text).toContain('External Team Member');
		expect(text).toContain('Vendor');
		expect(text).toContain('Acme Staffing');
		expect(text).not.toContain('Employee Code');
		expect(text).not.toContain('Attendance');
		expect(text).not.toContain('Present Days:');
		expect(text).not.toContain('Half Days:');
		expect(text).not.toContain('Weekly Offs:');
		expect(text).not.toContain('Holidays:');
		expect(text).not.toContain('Absent Days:');
		expect(text).not.toContain('Leave Days:');
	});

	it('writes project Logged Hours with regular/overtime split and worked-day summary', () => {
		const worksheet = sheet(buildWorkbook(externalData()));
		const text = sheetText(worksheet);

		expect(text).toContain('Worked Days: 2');
		expect(text).toContain('Project Hours: 12');

		const totalCol = 32; // 30 day columns + label + total
		const projectRow = worksheet.getRow(
			rowNumberFor(worksheet, 'PRJ-EXT — Audit')
		);
		// Day 3 is column D (index 4): 9.5h capped to 8h -> 8/24.
		expect(projectRow.getCell(4).value).toBeCloseTo(8 / 24);
		// Day 10 is column K (index 11): 2.5h -> 2.5/24.
		expect(projectRow.getCell(11).value).toBeCloseTo(2.5 / 24);
		expect(projectRow.getCell(totalCol).value).toBeCloseTo(10.5 / 24);

		const regularRow = worksheet.getRow(
			rowNumberFor(worksheet, 'Regular Hours')
		);
		expect(regularRow.getCell(4).value).toBeCloseTo(8 / 24);
		expect(regularRow.getCell(11).value).toBeCloseTo(2.5 / 24);
		expect(regularRow.getCell(totalCol).value).toBeCloseTo(10.5 / 24);

		const overtimeRow = worksheet.getRow(
			rowNumberFor(worksheet, 'Overtime Hours')
		);
		expect(overtimeRow.getCell(4).value).toBeCloseTo(1.5 / 24);
		expect(overtimeRow.getCell(11).value).toBe('');
		expect(overtimeRow.getCell(totalCol).value).toBeCloseTo(1.5 / 24);

		const totalRow = worksheet.getRow(
			rowNumberFor(worksheet, 'Total Monthly Hours')
		);
		expect(totalRow.getCell(totalCol).value).toBeCloseTo(12 / 24);
	});

	it('renders a zero-hour external month without error', () => {
		const data = externalData({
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
		});
		const worksheet = sheet(buildWorkbook(data));
		const text = sheetText(worksheet);

		expect(text).toContain('Worked Days: 0');
		expect(text).toContain('Project Hours: 0');
		const totalRow = worksheet.getRow(
			rowNumberFor(worksheet, 'Total Monthly Hours')
		);
		expect(totalRow.getCell(32).value).toBe(0);
	});

	it('uses an External filename carrying the vendor account name', () => {
		expect(fileBaseForExcel(externalData())).toBe(
			'Timesheet_External_NEHA_VENDOR_SEPTEMBER_2026.xlsx'
		);
	});
});

describe('excel-template for an Employee', () => {
	it('keeps the Attendance row and attendance summary counts', () => {
		const worksheet = sheet(buildWorkbook(employeeData()));
		const text = sheetText(worksheet);

		expect(text).toContain('Employee Code');
		expect(text).toContain('EMP-007');
		expect(text).toContain('Attendance');
		expect(text).toContain('Present Days: 1');
		expect(text).toContain('Absent Days: 1');
		expect(text).toContain('Leave Days: 1');
		expect(text).not.toContain('Worked Days:');
		expect(text).not.toContain('Project Hours:');
	});

	it('keeps attendance-time wording when hours come from attendance', () => {
		const data = employeeData({
			projects: [],
			hours: {
				daily: { '2026-09-04': 8 },
				normal: 8,
				overtime_daily: {},
				overtime: 0,
				total: 8,
				source: 'attendance',
			},
		});
		const text = sheetText(sheet(buildWorkbook(data)));

		expect(text).toContain('Hours and overtime are from attendance records');
	});

	it('keeps the employee filename', () => {
		expect(fileBaseForExcel(employeeData())).toBe(
			'Timesheet_ASHA_EMPLOYEE_SEPTEMBER_2026.xlsx'
		);
	});
});
