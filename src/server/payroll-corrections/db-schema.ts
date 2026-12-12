import {
	date,
	datetime,
	decimal,
	index,
	int,
	mysqlEnum,
	mysqlTable,
	uniqueIndex,
	varchar,
} from 'drizzle-orm/mysql-core';

/**
 * Payroll Correction tables (#495/#496) as the application reads and writes
 * them. These are query mappings, not a schema-generation source.
 *
 * A correction names one published, paid Payroll Slip and one component. Its
 * linked Additional Salary line is the later-run payment vehicle; a slip
 * adjustment records the one time that line was applied.
 */
export const payrollCorrections = mysqlTable(
	'payroll_corrections',
	{
		id: int('id').primaryKey().autoincrement(),
		payrollSlipId: int('payroll_slip_id').notNull(),
		employeeId: int('employee_id').notNull(),
		sourceMonth: date('source_month', { mode: 'string' }).notNull(),
		component: varchar('component', { length: 64 }).notNull(),
		componentKind: mysqlEnum('component_kind', [
			'earning',
			'deduction',
		]).notNull(),
		amount: decimal('amount', { precision: 12, scale: 2 }).notNull(),
		currency: varchar('currency', { length: 3 }).notNull(),
		reason: varchar('reason', { length: 1000 }).notNull(),
		evidence: varchar('evidence', { length: 2000 }).notNull(),
		status: mysqlEnum('status', ['pending', 'applied', 'cancelled']).notNull(),
		destinationMonth: date('destination_month', {
			mode: 'string',
		}).notNull(),
		idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull(),
		createdBy: int('created_by').notNull(),
		createdAt: datetime('created_at', { mode: 'string' }).notNull(),
		appliedAt: datetime('applied_at', { mode: 'string' }),
		cancelledAt: datetime('cancelled_at', { mode: 'string' }),
		cancelledReason: varchar('cancelled_reason', { length: 255 }),
	},
	(table) => [
		uniqueIndex('uk_payroll_correction_idempotency').on(table.idempotencyKey),
		index('idx_payroll_correction_slip').on(table.payrollSlipId),
		index('idx_payroll_correction_destination').on(
			table.destinationMonth,
			table.status
		),
	]
);

export const payrollAdditionalSalaries = mysqlTable(
	'payroll_additional_salaries',
	{
		id: int('id').primaryKey().autoincrement(),
		payrollCorrectionId: int('payroll_correction_id').notNull(),
		employeeId: int('employee_id').notNull(),
		destinationMonth: date('destination_month', {
			mode: 'string',
		}).notNull(),
		component: varchar('component', { length: 64 }).notNull(),
		componentKind: mysqlEnum('component_kind', [
			'earning',
			'deduction',
		]).notNull(),
		amount: decimal('amount', { precision: 12, scale: 2 }).notNull(),
		currency: varchar('currency', { length: 3 }).notNull(),
		status: mysqlEnum('status', [
			'pending',
			'reserved',
			'applied',
			'cancelled',
		]).notNull(),
		settlementState: mysqlEnum('settlement_state', [
			'payroll',
			'finance_settlement',
		]).notNull(),
		settlementReason: varchar('settlement_reason', { length: 100 }),
		reservedSlipId: int('reserved_slip_id'),
		appliedSlipId: int('applied_slip_id'),
		createdAt: datetime('created_at', { mode: 'string' }).notNull(),
		reservedAt: datetime('reserved_at', { mode: 'string' }),
		appliedAt: datetime('applied_at', { mode: 'string' }),
		cancelledAt: datetime('cancelled_at', { mode: 'string' }),
	},
	(table) => [
		uniqueIndex('uk_additional_salary_correction').on(
			table.payrollCorrectionId
		),
		index('idx_additional_salary_applied_slip').on(table.appliedSlipId),
		index('idx_additional_salary_destination').on(
			table.destinationMonth,
			table.status,
			table.settlementState
		),
		index('idx_additional_salary_employee').on(table.employeeId),
	]
);

export const payrollSlipAdjustments = mysqlTable(
	'payroll_slip_adjustments',
	{
		id: int('id').primaryKey().autoincrement(),
		payrollSlipId: int('payroll_slip_id').notNull(),
		additionalSalaryId: int('additional_salary_id').notNull(),
		component: varchar('component', { length: 64 }).notNull(),
		componentKind: mysqlEnum('component_kind', [
			'earning',
			'deduction',
		]).notNull(),
		amount: decimal('amount', { precision: 12, scale: 2 }).notNull(),
		sourceMonth: date('source_month', { mode: 'string' }).notNull(),
		appliedAt: datetime('applied_at', { mode: 'string' }).notNull(),
	},
	(table) => [
		uniqueIndex('uk_slip_adjustment_additional_salary').on(
			table.additionalSalaryId
		),
		index('idx_slip_adjustment_slip').on(table.payrollSlipId),
	]
);
