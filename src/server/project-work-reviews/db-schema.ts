import {
	date,
	datetime,
	index,
	int,
	mysqlEnum,
	mysqlTable,
	uniqueIndex,
	varchar,
} from 'drizzle-orm/mysql-core';

/**
 * Project Lead reviews of a Project's recorded work (#499).
 *
 * One row is one append-only review version for a Project, Employee, and IST
 * month. A correction or withdrawal inserts the next `version`; the highest
 * version is the current state and every older version remains stored history.
 * `month` is always the first day of the month. The review is optional payroll
 * evidence: it carries no pay amount, Pay Basis, or Payroll Slip link.
 */
export const projectWorkReviews = mysqlTable(
	'project_work_reviews',
	{
		id: int('id').primaryKey().autoincrement(),
		projectId: int('project_id').notNull(),
		employeeId: int('employee_id').notNull(),
		month: date('month', { mode: 'string' }).notNull(),
		version: int('version').notNull(),
		status: mysqlEnum('status', ['reviewed', 'withdrawn']).notNull(),
		note: varchar('note', { length: 1000 }),
		reviewedBy: int('reviewed_by').notNull(),
		reviewedAt: datetime('reviewed_at', { mode: 'string' }).notNull(),
	},
	(table) => [
		uniqueIndex('uk_project_work_review_version').on(
			table.projectId,
			table.employeeId,
			table.month,
			table.version
		),
		index('idx_project_work_review_employee_month').on(
			table.employeeId,
			table.month,
			table.projectId
		),
		index('idx_project_work_review_project_month').on(
			table.projectId,
			table.month
		),
	]
);
