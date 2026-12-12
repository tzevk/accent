import {
	date,
	datetime,
	int,
	longtext,
	mysqlTable,
	varchar,
} from 'drizzle-orm/mysql-core';

// Partial query mapping. The forward migration owns the table definitions.
export const statutoryCompanySettings = mysqlTable(
	'payroll_statutory_company_settings',
	{
		id: int('id').primaryKey().autoincrement(),
		companyKey: varchar('company_key', { length: 100 }).notNull(),
		effectiveFrom: date('effective_from', { mode: 'string' }),
		effectiveTo: date('effective_to', { mode: 'string' }),
		settings: longtext('settings'),
		reviewedBy: int('reviewed_by'),
		reviewedAt: datetime('reviewed_at', { mode: 'string', fsp: 3 }),
		version: int('version').notNull().default(1),
		reviewHistory: longtext('review_history').notNull().default('[]'),
	}
);

export const statutoryEmployeeEligibility = mysqlTable(
	'payroll_statutory_employee_eligibility',
	{
		id: int('id').primaryKey().autoincrement(),
		employeeId: int('employee_id').notNull(),
		effectiveFrom: date('effective_from', { mode: 'string' }),
		effectiveTo: date('effective_to', { mode: 'string' }),
		eligibility: longtext('eligibility'),
		reviewedBy: int('reviewed_by'),
		reviewedAt: datetime('reviewed_at', { mode: 'string', fsp: 3 }),
		version: int('version').notNull().default(1),
		reviewHistory: longtext('review_history').notNull().default('[]'),
	}
);

export const statutoryOpenings = mysqlTable('payroll_statutory_openings', {
	id: int('id').primaryKey().autoincrement(),
	employeeId: int('employee_id').notNull(),
	fiscalYearStart: date('fiscal_year_start', { mode: 'string' }).notNull(),
	openings: longtext('openings'),
	reviewedBy: int('reviewed_by'),
	reviewedAt: datetime('reviewed_at', { mode: 'string', fsp: 3 }),
	version: int('version').notNull().default(1),
	reviewHistory: longtext('review_history').notNull().default('[]'),
});
