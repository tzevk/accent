import { createPool, type Pool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	listPayrollStatutorySelections,
	readPayrollStatutorySelection,
	recordPayrollStatutorySelection,
} from './statutory-selection';
import type { ExplicitCalendarDateEvidence } from './payroll-period-factor';

/**
 * Real MariaDB proof for the statutory selection writer/reader. Opt-in only:
 * set INTEGRATION_DB_HOST/PORT/USER/PASSWORD/NAME to an owned loopback
 * disposable database (name must contain "integration") that has the
 * payroll_statutory_selections table, then run this file. Without that
 * environment the suite skips; CI unit runs never touch a database here.
 */

const env = {
	host: process.env.INTEGRATION_DB_HOST,
	port: process.env.INTEGRATION_DB_PORT,
	user: process.env.INTEGRATION_DB_USER,
	password: process.env.INTEGRATION_DB_PASSWORD ?? '',
	name: process.env.INTEGRATION_DB_NAME,
};

const enabled =
	Boolean(env.host) &&
	Boolean(env.port) &&
	Boolean(env.user) &&
	Boolean(env.name) &&
	['127.0.0.1', 'localhost', '::1'].includes(env.host ?? '') &&
	(env.name ?? '').includes('integration');

const describeIntegration = enabled ? describe : describe.skip;

const explicitDate = (date: string): ExplicitCalendarDateEvidence => ({
	state: 'explicit',
	date,
});

const command = (
	effectiveFrom: string,
	payrollPeriodStartDate: string,
	payrollPeriodEndDate: string
) => ({
	companyKey: 'Accent Techno Solutions Pvt Ltd',
	taxSlabName: 'New Tax Regime: 2025-2026',
	effectiveFrom,
	effectiveTo: null,
	payrollPeriodStartDate,
	payrollPeriodEndDate,
	taxableEarningCodes: ['TAXABLE'],
	tdsComponentCode: 'INCOME_TAX',
	tdsPrecision: 2,
	tdsDependsOnPaymentDays: false,
	componentNames: { TAXABLE: 'Taxable Salary' },
	target: null,
});

// Omits `payrollPeriod` on purpose: reads must consume the persisted
// company's persisted Payroll Period stored on the covering selection row.
const readFor = (pool: Pool, month: string) =>
	readPayrollStatutorySelection(pool as never, {
		month,
		joiningDate: explicitDate('2020-01-01'),
		relievingDate: { state: 'explicit_none' },
	});

describeIntegration('payroll statutory selection — MariaDB', () => {
	let pool: Pool;

	beforeAll(async () => {
		pool = createPool({
			host: env.host,
			port: Number(env.port),
			user: env.user,
			password: env.password,
			database: env.name,
			multipleStatements: false,
			dateStrings: true,
		});
		await pool.query('DELETE FROM payroll_statutory_selections');
		// Writer anchor prerequisite: a committed company-settings row for
		// the company (also the known-company evidence for the writer).
		await pool.query(
			`DELETE FROM payroll_statutory_company_settings WHERE company_key = ?`,
			['Accent Techno Solutions Pvt Ltd']
		);
		await pool.query(
			`INSERT INTO payroll_statutory_company_settings
				(company_key, effective_from, effective_to, settings,
				 reviewed_by, reviewed_at, version)
			 VALUES (?, '2026-04-01', NULL, ?, 7, UTC_TIMESTAMP(3), 1)`,
			[
				'Accent Techno Solutions Pvt Ltd',
				JSON.stringify({
					epfEnabled: false,
					esicEnabled: false,
					professionalTaxEnabled: false,
					lwfEnabled: false,
					multiCompanyEnabled: false,
				}),
			]
		);
	});

	afterAll(async () => {
		await pool.query('DELETE FROM payroll_statutory_selections');
		await pool.query(
			`DELETE FROM payroll_statutory_company_settings WHERE company_key = ?`,
			['Accent Techno Solutions Pvt Ltd']
		);
		await pool.end();
	});

	it('records a reviewed selection and reads it back ready', async () => {
		const connection = await pool.getConnection();
		try {
			await connection.beginTransaction();
			const recorded = await recordPayrollStatutorySelection(
				connection,
				command('2026-04-01', '2026-04-01', '2027-03-31'),
				7
			);
			expect(recorded.id).toBeGreaterThan(0);
			expect(recorded.version).toBe(1);
			expect(recorded.payrollPeriodStartDate).toBe('2026-04-01');
			expect(recorded.payrollPeriodEndDate).toBe('2027-03-31');
			await connection.commit();
		} finally {
			connection.release();
		}

		const result = await readFor(pool, '2026-10');
		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.companyKey).toBe('Accent Techno Solutions Pvt Ltd');
		expect(result.incomeTax.remainingSubPeriods).toEqual({
			state: 'explicit',
			amount: '6',
		});
		expect(result.payrollPeriod).toEqual({
			startDate: '2026-04-01',
			endDate: '2027-03-31',
			frequency: 'Monthly',
		});
		expect(result.selection.payrollPeriodStartDate).toBe('2026-04-01');
		expect(result.selection.payrollPeriodEndDate).toBe('2027-03-31');
		const listed = await listPayrollStatutorySelections(pool as never);
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({
			payrollPeriodStartDate: '2026-04-01',
			payrollPeriodEndDate: '2027-03-31',
		});
	});

	it('closes the open predecessor when a dated successor is recorded', async () => {
		const connection = await pool.getConnection();
		try {
			await connection.beginTransaction();
			await recordPayrollStatutorySelection(
				connection,
				command('2027-04-01', '2027-04-01', '2028-03-31'),
				7
			);
			await connection.commit();
		} finally {
			connection.release();
		}

		const before = await readFor(pool, '2026-10');
		expect(before.kind).toBe('ready');
		if (before.kind === 'ready') {
			expect(before.selection.effectiveTo).toBe('2027-03-31');
			expect(before.payrollPeriod.startDate).toBe('2026-04-01');
			expect(before.payrollPeriod.endDate).toBe('2027-03-31');
		}
		const after = await readFor(pool, '2027-05');
		expect(after.kind).toBe('ready');
		if (after.kind === 'ready') {
			expect(after.selection.effectiveFrom).toBe('2027-04-01');
			expect(after.selection.effectiveTo).toBeNull();
			expect(after.selection.payrollPeriodStartDate).toBe('2027-04-01');
			expect(after.selection.payrollPeriodEndDate).toBe('2028-03-31');
			expect(after.payrollPeriod).toEqual({
				startDate: '2027-04-01',
				endDate: '2028-03-31',
				frequency: 'Monthly',
			});
		}
	});

	it('refuses an overlapping insert inside the caller transaction', async () => {
		const connection = await pool.getConnection();
		try {
			await connection.beginTransaction();
			await expect(
				recordPayrollStatutorySelection(
					connection,
					command('2026-06-01', '2026-04-01', '2027-03-31'),
					7
				)
			).rejects.toMatchObject({
				code: 'payroll_statutory_selection_overlap',
			});
			await connection.rollback();
		} finally {
			connection.release();
		}
	});

	it('blocks a slip month outside the persisted payroll period', async () => {
		const result = await readFor(pool, '2028-05');
		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(
			result.blockers.some(
				({ code, periodFactorCode }) =>
					code === 'period_factor_blocked' &&
					periodFactorCode === 'slip-period-outside-payroll-period'
			)
		).toBe(true);
	});
});
