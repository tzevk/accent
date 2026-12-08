import {
	date,
	datetime,
	decimal,
	index,
	int,
	mysqlEnum,
	mysqlTable,
	text,
	uniqueIndex,
} from 'drizzle-orm/mysql-core';

/**
 * Monthly Timesheet submissions (#491).
 *
 * One row is one submitted version of an Employee's month. Rows are
 * append-only evidence: a resubmission inserts the next `version` and marks the
 * replaced row `superseded`, unless payroll already recorded it (`payrolled`).
 * The highest version is the current submission.
 *
 * `month` is always the first day of the IST payroll month. `payable_hours`
 * and `evidence` are the exact figures reviewed by the Employee; payroll must
 * price the stored version rather than re-reading the live Timesheet.
 */
export const employeeTimesheetSubmissions = mysqlTable(
	'employee_timesheet_submissions',
	{
		id: int('id').primaryKey().autoincrement(),
		employeeId: int('employee_id').notNull(),
		month: date('month', { mode: 'string' }).notNull(),
		version: int('version').notNull(),
		status: mysqlEnum('status', [
			'submitted',
			'superseded',
			'payrolled',
		]).notNull(),
		payableHours: decimal('payable_hours', {
			precision: 12,
			scale: 4,
		}).notNull(),
		evidence: text('evidence').notNull(),
		submittedBy: int('submitted_by').notNull(),
		submittedAt: datetime('submitted_at', { mode: 'string' }).notNull(),
		payrollSlipId: int('payroll_slip_id'),
		payrolledAt: datetime('payrolled_at', { mode: 'string' }),
	},
	(table) => [
		uniqueIndex('uk_employee_timesheet_submission_version').on(
			table.employeeId,
			table.month,
			table.version
		),
		index('idx_employee_timesheet_submission_month_status').on(
			table.month,
			table.status
		),
	]
);
