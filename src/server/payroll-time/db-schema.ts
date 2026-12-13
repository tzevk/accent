import {
	date,
	int,
	mysqlTable,
	timestamp,
	uniqueIndex,
	varchar,
} from 'drizzle-orm/mysql-core';

/**
 * Drizzle mapping for the payroll time review table. This is a partial
 * schema: the database is authored by forward SQL migrations, not generated
 * from this file. See `src/server/payroll-time/` for the loader and rules.
 */
export const payrollTimeReviews = mysqlTable(
	'payroll_time_reviews',
	{
		id: int('id').primaryKey().autoincrement(),
		employeeId: int('employee_id').notNull(),
		/** First day of the reviewed month (YYYY-MM-01), like payroll_slips.month. */
		month: date('month', { mode: 'string' }).notNull(),
		workDate: date('work_date', { mode: 'string' }).notNull(),
		outcome: varchar('outcome', { length: 16 }).notNull(),
		minutes: int('minutes').notNull(),
		inputFingerprint: varchar('input_fingerprint', { length: 64 }).notNull(),
		confirmedBy: int('confirmed_by').notNull(),
		confirmedAt: timestamp('confirmed_at', { mode: 'string' })
			.notNull()
			.defaultNow(),
		note: varchar('note', { length: 500 }),
		createdAt: timestamp('created_at', { mode: 'string' })
			.notNull()
			.defaultNow(),
		updatedAt: timestamp('updated_at', { mode: 'string' })
			.notNull()
			.defaultNow()
			.onUpdateNow(),
	},
	(table) => [
		uniqueIndex('uk_payroll_time_review_day').on(
			table.employeeId,
			table.month,
			table.workDate
		),
	]
);
