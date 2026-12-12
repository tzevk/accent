import { createPool, type Pool, type PoolConnection } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PayrollSettingsEvidence } from './calculation-inputs';
import {
	FRAPPE_PAYROLL_BASELINE_REVISIONS,
	readPayrollSlipProvenanceBySlipId,
	readPayrollSlipProvenanceForEmployeeMonth,
	recordPayrollSlipProvenance,
	type RecordPayrollSlipProvenanceInput,
} from './slip-provenance';

/**
 * Real MariaDB proof for the slip provenance seam. Opt-in only: set
 * INTEGRATION_DB_HOST/PORT/USER/PASSWORD/NAME to an owned loopback
 * disposable database (name must contain "integration") that has already
 * been migrated with `npm run migrate`, then run this file. Without that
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

const settings: PayrollSettingsEvidence = {
	payrollBasedOn: 'Leave',
	includeHolidaysInTotalWorkingDays: false,
	considerMarkedAttendanceOnHolidays: false,
	considerUnmarkedAttendanceAs: 'Present',
	dailyWagesFractionForHalfDay: '0.5',
	rounding: 'commercial',
};

describeIntegration('payroll slip provenance — MariaDB', () => {
	let pool: Pool;
	let connection: PoolConnection;
	let employeeId = 0;
	let agreementId = 0;
	let mainSlipId = 0;
	const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

	function inputFor(
		slipId: number,
		month: string
	): RecordPayrollSlipProvenanceInput {
		return {
			slipId,
			employeeId,
			month,
			companyKey: 'Integration Company',
			calculator: {
				calculatorId: 'statutory-pipeline',
				calculatorVersion: 1,
				baseline: { ...FRAPPE_PAYROLL_BASELINE_REVISIONS },
			},
			settings,
			paymentDays: '20',
			totalWorkingDays: '21',
			payBasis: 'monthly',
			agreement: { agreementId, agreementVersion: 1 },
			submittedTimesheet: { state: 'missing' },
			components: {
				earnings: [
					{
						code: 'basic',
						amount: '952.38',
						defaultAmount: '1000.00',
						excludeFromTotal: false,
						precision: 2,
					},
					{
						code: 'bonus',
						amount: '100.00',
						defaultAmount: '100.00',
						excludeFromTotal: false,
						precision: 2,
					},
				],
				deductions: [
					{
						code: 'pf',
						amount: '50.00',
						defaultAmount: '50.00',
						excludeFromTotal: false,
						precision: 2,
					},
				],
				employerContributions: [
					{
						code: 'pf_employer',
						amount: '50.00',
						defaultAmount: '50.00',
						excludeFromTotal: false,
						precision: 2,
					},
				],
			},
			totals: {
				grossPay: '1052.38',
				totalDeductions: '50.00',
				netPay: '1002.38',
				roundedNetPay: '1002',
				employerContributionTotal: '50.00',
				periodCtc: '1102.38',
			},
		};
	}

	async function insertSlip(monthDate: string, totalEarnings: string) {
		const [result] = await connection.execute(
			`INSERT INTO payroll_slips
				(month, employee_id, gross, basic, hra, conveyance, call_allowance,
				 total_earnings, total_deductions, net_pay, employer_cost,
				 total_employer_contributions)
			 VALUES (?, ?, 1052.38, 952.38, 0, 0, 0, ?, 50.00, 1002.38, 1102.38, 50.00)`,
			[monthDate, employeeId, totalEarnings]
		);
		return (result as { insertId: number }).insertId;
	}

	beforeAll(async () => {
		pool = createPool({
			host: env.host,
			port: Number(env.port),
			user: env.user,
			password: env.password,
			database: env.name,
			multipleStatements: false,
		});
		connection = await pool.getConnection();

		const [employee] = await connection.execute(
			`INSERT INTO employees (employee_id, first_name, last_name, email)
			 VALUES (?, 'Provenance', 'Probe', ?)`,
			[`S501${suffix}`.slice(0, 20), `slip501-${suffix}@example.invalid`]
		);
		employeeId = (employee as { insertId: number }).insertId;

		const terms = JSON.stringify({
			payBasis: 'monthly',
			payStream: 'payroll',
			components: [
				{
					code: 'basic',
					kind: 'earning',
					amount: '1000.00',
					proration: 'payment_days',
				},
			],
		});
		const [agreement] = await connection.execute(
			`INSERT INTO payroll_agreements
				(employee_id, effective_from, is_eligible, terms, reviewed_by, reviewed_at, version)
			 VALUES (?, '2026-01-01', 1, ?, 7, '2026-01-02 10:00:00', 1)`,
			[employeeId, terms]
		);
		agreementId = (agreement as { insertId: number }).insertId;
	}, 30_000);

	afterAll(async () => {
		if (!connection || !employeeId) return;
		await connection.execute(
			`DELETE FROM payroll_slip_provenance WHERE employee_id = ?`,
			[employeeId]
		);
		await connection.execute(
			`DELETE FROM employee_salary_payroll_use WHERE employee_id = ?`,
			[employeeId]
		);
		await connection.execute(
			`DELETE FROM payroll_slips WHERE employee_id = ?`,
			[employeeId]
		);
		await connection.execute(
			`DELETE FROM payroll_agreements WHERE employee_id = ?`,
			[employeeId]
		);
		await connection.execute(
			`DELETE FROM employee_salary_timelines WHERE employee_id = ?`,
			[employeeId]
		);
		await connection.execute(`DELETE FROM employees WHERE id = ?`, [
			employeeId,
		]);
		connection.release();
		await pool.end();
	});

	it('records provenance and use, rejects duplicates and mismatches, and survives slip deletion', async () => {
		// Happy path in one caller transaction.
		await connection.beginTransaction();
		try {
			mainSlipId = await insertSlip('2026-02-01', '1052.38');
			const stored = await recordPayrollSlipProvenance(
				connection,
				inputFor(mainSlipId, '2026-02')
			);
			expect(stored.month).toBe('2026-02-01');
			expect(stored.payload.legacyTotals?.totalEarnings).toBe('1052.38');
			await connection.commit();
		} catch (error) {
			await connection.rollback();
			throw error;
		}

		const [useRows] = await pool.query(
			`SELECT agreement_source, evidence FROM employee_salary_payroll_use
			 WHERE employee_id = ? AND month = '2026-02-01'`,
			[employeeId]
		);
		expect(useRows).toEqual([
			expect.objectContaining({
				agreement_source: 'payroll_agreements',
				evidence: 'payroll_generation',
			}),
		]);

		// Duplicate provenance rejects and rolls back with its transaction.
		await connection.beginTransaction();
		await expect(
			recordPayrollSlipProvenance(connection, inputFor(mainSlipId, '2026-02'))
		).rejects.toMatchObject({ code: 'duplicate_provenance' });
		await connection.rollback();

		// A legacy-total mismatch rejects; the slip insert rolls back too.
		await connection.beginTransaction();
		const mismatchSlipId = await insertSlip('2026-03-01', '9999.00');
		await expect(
			recordPayrollSlipProvenance(
				connection,
				inputFor(mismatchSlipId, '2026-03')
			)
		).rejects.toMatchObject({ code: 'slip_mismatch' });
		await connection.rollback();
		const [mismatchRows] = await pool.query(
			`SELECT id FROM payroll_slips WHERE id = ?`,
			[mismatchSlipId]
		);
		expect(mismatchRows).toEqual([]);

		// Rolling back a recording transaction leaves no provenance or use.
		await connection.beginTransaction();
		const rolledBackSlipId = await insertSlip('2026-04-01', '1052.38');
		await recordPayrollSlipProvenance(
			connection,
			inputFor(rolledBackSlipId, '2026-04')
		);
		await connection.rollback();
		const [rolledBackRows] = await pool.query(
			`SELECT id FROM payroll_slip_provenance WHERE slip_id = ?`,
			[rolledBackSlipId]
		);
		expect(rolledBackRows).toEqual([]);

		// Historical read: no row means null, never a backfilled guess.
		await expect(
			readPayrollSlipProvenanceBySlipId(connection, rolledBackSlipId)
		).resolves.toBeNull();

		// Hard-deleting the draft slip (the slips DELETE lifecycle) cannot
		// erase durable provenance or payroll-use evidence.
		await connection.execute(`DELETE FROM payroll_slips WHERE id = ?`, [
			mainSlipId,
		]);
		const surviving = await readPayrollSlipProvenanceBySlipId(
			connection,
			mainSlipId
		);
		expect(surviving?.slipId).toBe(mainSlipId);
		const forMonth = await readPayrollSlipProvenanceForEmployeeMonth(
			connection,
			{ employeeId, month: '2026-02' }
		);
		expect(forMonth.map((row) => row.slipId)).toEqual([mainSlipId]);
		const [useAfterDelete] = await pool.query(
			`SELECT id FROM employee_salary_payroll_use
			 WHERE employee_id = ? AND month = '2026-02-01'`,
			[employeeId]
		);
		expect(useAfterDelete).toHaveLength(1);
	}, 30_000);
});
