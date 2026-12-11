import { createPool, type Pool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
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

const command = (effectiveFrom: string) => ({
	companyKey: 'Accent Techno Solutions Pvt Ltd',
	taxSlabName: 'New Tax Regime: 2025-2026',
	effectiveFrom,
	effectiveTo: null,
	taxableEarningCodes: ['TAXABLE'],
	tdsComponentCode: 'INCOME_TAX',
	tdsPrecision: 2,
	tdsDependsOnPaymentDays: false,
	componentNames: { TAXABLE: 'Taxable Salary' },
	target: null,
});

const readFor = (
	pool: Pool,
	month: string,
	periodStart: string,
	periodEnd: string
) =>
	readPayrollStatutorySelection(pool as never, {
		month,
		joiningDate: explicitDate('2020-01-01'),
		relievingDate: { state: 'explicit_none' },
		payrollPeriod: {
			state: 'explicit',
			startDate: periodStart,
			endDate: periodEnd,
		},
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
	});

	afterAll(async () => {
		await pool.query('DELETE FROM payroll_statutory_selections');
		await pool.end();
	});

	it('records a reviewed selection and reads it back ready', async () => {
		const connection = await pool.getConnection();
		try {
			await connection.beginTransaction();
			const recorded = await recordPayrollStatutorySelection(
				connection,
				command('2026-04-01'),
				7
			);
			expect(recorded.id).toBeGreaterThan(0);
			expect(recorded.version).toBe(1);
			await connection.commit();
		} finally {
			connection.release();
		}

		const result = await readFor(pool, '2026-10', '2026-04-01', '2027-03-31');
		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.companyKey).toBe('Accent Techno Solutions Pvt Ltd');
		expect(result.incomeTax.remainingSubPeriods).toEqual({
			state: 'explicit',
			amount: '6',
		});
	});

	it('closes the open predecessor when a dated successor is recorded', async () => {
		const connection = await pool.getConnection();
		try {
			await connection.beginTransaction();
			await recordPayrollStatutorySelection(
				connection,
				command('2027-04-01'),
				7
			);
			await connection.commit();
		} finally {
			connection.release();
		}

		const before = await readFor(pool, '2026-10', '2026-04-01', '2027-03-31');
		expect(before.kind).toBe('ready');
		if (before.kind === 'ready') {
			expect(before.selection.effectiveTo).toBe('2027-03-31');
		}
		const after = await readFor(pool, '2027-05', '2027-04-01', '2028-03-31');
		expect(after.kind).toBe('ready');
		if (after.kind === 'ready') {
			expect(after.selection.effectiveFrom).toBe('2027-04-01');
			expect(after.selection.effectiveTo).toBeNull();
		}
	});

	it('refuses an overlapping insert inside the caller transaction', async () => {
		const connection = await pool.getConnection();
		try {
			await connection.beginTransaction();
			await expect(
				recordPayrollStatutorySelection(connection, command('2026-06-01'), 7)
			).rejects.toMatchObject({
				code: 'payroll_statutory_selection_overlap',
			});
			await connection.rollback();
		} finally {
			connection.release();
		}
	});
});
