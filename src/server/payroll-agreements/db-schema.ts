import {
	date,
	datetime,
	int,
	longtext,
	mysqlTable,
	tinyint,
} from 'drizzle-orm/mysql-core';

// Partial query mapping. The forward migration owns the table definition.
export const payrollAgreements = mysqlTable('payroll_agreements', {
	id: int('id').primaryKey().autoincrement(),
	employeeId: int('employee_id').notNull(),
	legacyProfileId: int('legacy_profile_id'),
	legacySnapshot: longtext('legacy_snapshot'),
	effectiveFrom: date('effective_from', { mode: 'string' }),
	effectiveTo: date('effective_to', { mode: 'string' }),
	isEligible: tinyint('is_eligible').notNull(),
	terms: longtext('terms'),
	reviewedBy: int('reviewed_by'),
	reviewedAt: datetime('reviewed_at', { mode: 'string', fsp: 3 }),
	version: int('version').notNull().default(1),
	reviewHistory: longtext('review_history').notNull().default('[]'),
});
