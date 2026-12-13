import {
	date,
	decimal,
	int,
	mysqlTable,
	timestamp,
	tinyint,
	uniqueIndex,
	varchar,
} from 'drizzle-orm/mysql-core';

/**
 * Drizzle mapping for the HR-reviewed income-tax opening table (#512).
 * This is a partial schema: the database is authored by forward SQL
 * migrations, not generated from this file. See `./index.ts` for the
 * resolution rules.
 */
export const payrollTaxOpenings = mysqlTable(
	'payroll_tax_openings',
	{
		id: int('id').primaryKey().autoincrement(),
		employeeId: int('employee_id').notNull(),
		/** India tax period (financial year) start, always April 1. */
		taxPeriodStart: date('tax_period_start', { mode: 'string' }).notNull(),
		/** Employee-chosen pinned slab name; null uses the covering regime. */
		taxSlabName: varchar('tax_slab_name', { length: 120 }),
		/** NULL is missing evidence; explicit 0.00 is recorded evidence. */
		openingTaxableEarnings: decimal('opening_taxable_earnings', {
			precision: 14,
			scale: 2,
		}),
		openingTaxDeducted: decimal('opening_tax_deducted', {
			precision: 14,
			scale: 2,
		}),
		otherIncomes: decimal('other_incomes', { precision: 14, scale: 2 }),
		/** Reviewed exemption from income tax for this period. */
		tdsExempt: tinyint('tds_exempt').notNull().default(0),
		/** Last month (YYYY-MM-01) the opening figures cover, if any. */
		openingThroughMonth: date('opening_through_month', { mode: 'string' }),
		note: varchar('note', { length: 500 }),
		recordedBy: int('recorded_by').notNull(),
		createdAt: timestamp('created_at', { mode: 'string' })
			.notNull()
			.defaultNow(),
		updatedAt: timestamp('updated_at', { mode: 'string' })
			.notNull()
			.defaultNow()
			.onUpdateNow(),
	},
	(table) => [
		uniqueIndex('uk_payroll_tax_opening_period').on(
			table.employeeId,
			table.taxPeriodStart
		),
	]
);
