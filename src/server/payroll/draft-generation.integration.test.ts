import { createPool, type Pool, type PoolConnection } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	generatePayrollDraft,
	PayrollDraftGenerationError,
} from './draft-generation';
import { readPayrollSlipProvenanceBySlipId } from './slip-provenance';

/**
 * Real MariaDB proof for the draft-generation adapter. Opt-in only: set
 * INTEGRATION_DB_HOST/PORT/USER/PASSWORD/NAME to an owned loopback
 * disposable database (name must contain "integration") that has already
 * been migrated with `npm run migrate`, then run this file. Without that
 * environment the suite skips; CI unit runs never touch a database here.
 *
 * One sequential scenario proves, on the migrated schema: a created draft
 * slip carrying the mapped columns plus its provenance row, durable payroll
 * use row, and a single legacy timeline version advance in one caller
 * transaction; a duplicate Employee+month rejection that rolls back; a
 * blocked preview that writes nothing; and a rolled-back generation that
 * leaves no partial slip, provenance, or use rows behind.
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

const COMPANY_KEY = 'Draft Proof Co';
const ACTOR_ID = 7;

describeIntegration('payroll draft generation — MariaDB', () => {
	let pool: Pool;
	let connection: PoolConnection;
	let employeeId = 0;
	let createdSlipId = 0;
	const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

	async function insertId(
		sqlText: string,
		params: Array<string | number | null>
	): Promise<number> {
		const [result] = await connection.execute(sqlText, params);
		const header = result as { insertId: number };
		expect(Number.isInteger(header.insertId)).toBe(true);
		return header.insertId;
	}

	async function countRows(
		sqlText: string,
		params: unknown[]
	): Promise<number> {
		const [rows] = await pool.query(sqlText, params);
		return Number((rows as Array<Record<string, unknown>>)[0]?.n ?? -1);
	}

	async function timelineVersion(): Promise<number | null> {
		const [rows] = await pool.query(
			`SELECT version FROM employee_salary_timelines WHERE employee_id = ?`,
			[employeeId]
		);
		const row = (rows as Array<Record<string, unknown>>)[0];
		return row === undefined ? null : Number(row.version);
	}

	beforeAll(async () => {
		pool = createPool({
			host: env.host,
			port: Number(env.port),
			user: env.user,
			password: env.password,
			database: env.name,
			multipleStatements: false,
			// Matches the application pool: DATE columns read back as strings.
			dateStrings: true,
		});
		connection = await pool.getConnection();

		employeeId = await insertId(
			`INSERT INTO employees
				(employee_id, first_name, last_name, email, hire_date, joining_date, isDelete)
			 VALUES (?, 'Draft', 'Proof', ?, '2026-01-01', '2026-01-01', 0)`,
			[`S501D${suffix}`.slice(0, 20), `draft501-${suffix}@example.invalid`]
		);

		const terms = JSON.stringify({
			payBasis: 'monthly',
			payStream: 'payroll',
			components: [
				{
					code: 'basic',
					kind: 'earning',
					amount: '50000.00',
					proration: 'fixed',
				},
				{
					code: 'hra',
					kind: 'earning',
					amount: '20000.00',
					proration: 'fixed',
				},
				{
					code: 'special_allowance',
					kind: 'earning',
					amount: '5000.00',
					proration: 'fixed',
				},
				{
					code: 'pf',
					kind: 'deduction',
					amount: '6000.00',
					proration: 'fixed',
				},
				{
					code: 'recovery',
					kind: 'deduction',
					amount: '1000.00',
					proration: 'fixed',
				},
				{
					code: 'pf_employer',
					kind: 'employer_contribution',
					amount: '7200.00',
					proration: 'fixed',
				},
				{
					code: 'gratuity',
					kind: 'employer_contribution',
					amount: '2400.00',
					proration: 'fixed',
				},
			],
		});
		const agreementId = await insertId(
			`INSERT INTO payroll_agreements
				(employee_id, effective_from, is_eligible, terms, reviewed_by, reviewed_at, version)
			 VALUES (?, '2026-01-01', 1, ?, ?, '2026-01-02 10:00:00', 2)`,
			[employeeId, terms, ACTOR_ID]
		);
		expect(agreementId).toBeGreaterThan(0);

		await connection.execute(
			`INSERT INTO payroll_calculation_settings
				(version, effective_from, effective_to, payroll_based_on,
				 include_holidays_in_total_working_days,
				 consider_marked_attendance_on_holidays,
				 consider_unmarked_attendance_as, daily_wages_fraction_for_half_day,
				 rounding)
			 VALUES (1, '2026-01-01', NULL, 'Leave', 0, 0, 'Present', 0.5, 'commercial')`
		);

		await connection.execute(
			`INSERT INTO payroll_statutory_company_settings
				(company_key, effective_from, effective_to, settings, reviewed_by, reviewed_at, version)
			 VALUES (?, '2026-01-01', NULL, ?, ?, '2026-01-02 10:00:00', 1)`,
			[
				COMPANY_KEY,
				JSON.stringify({
					epfEnabled: false,
					esicEnabled: false,
					professionalTaxEnabled: false,
					lwfEnabled: false,
					multiCompanyEnabled: false,
				}),
				ACTOR_ID,
			]
		);

		await connection.execute(
			`INSERT INTO payroll_statutory_employee_eligibility
				(employee_id, effective_from, effective_to, eligibility, reviewed_by, reviewed_at, version)
			 VALUES (?, '2026-01-01', NULL, ?, ?, '2026-01-02 10:00:00', 1)`,
			[
				employeeId,
				JSON.stringify({
					epfApplicable: false,
					contributeOnActualPfWage: false,
					isPersonWithDisability: false,
					lwfExempted: false,
					employmentState: 'Karnataka',
					vpf: null,
				}),
				ACTOR_ID,
			]
		);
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
			`DELETE FROM payroll_statutory_employee_eligibility WHERE employee_id = ?`,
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
		await connection.execute(
			`DELETE FROM payroll_statutory_company_settings WHERE company_key = ?`,
			[COMPANY_KEY]
		);
		await connection.execute(
			`DELETE FROM payroll_calculation_settings WHERE effective_from = '2026-01-01'`
		);
		await connection.execute(`DELETE FROM employees WHERE id = ?`, [
			employeeId,
		]);
		connection.release();
		await pool.end();
	});

	it('creates one draft slip with provenance and use, rejects duplicates, writes nothing when blocked, and rolls back cleanly', async () => {
		// Happy path in one caller transaction.
		await connection.beginTransaction();
		try {
			const created = await generatePayrollDraft(connection, {
				employeeId,
				month: '2026-06',
				companyKey: COMPANY_KEY,
				incomeTax: { kind: 'none' },
				recordedBy: ACTOR_ID,
			});
			expect(created.kind).toBe('created');
			if (created.kind !== 'created') return;
			createdSlipId = created.slipId;
			expect(created.provenance.slipId).toBe(createdSlipId);
			expect(created.provenance.payload.totals.grossPay).toBe('75000');
			await connection.commit();
		} catch (error) {
			await connection.rollback();
			throw error;
		}

		const [slipRows] = await pool.query(
			`SELECT month, employee_id, basic, hra, other_allowances, pf_employee,
					other_deductions, pf_employer, gratuity, total_earnings,
					total_deductions, net_pay, total_employer_contributions,
					employer_cost, payment_status, salary_profile_id,
					salary_profile_source, salary_type
			 FROM payroll_slips WHERE id = ?`,
			[createdSlipId]
		);
		const slip = (slipRows as Array<Record<string, unknown>>)[0];
		expect(slip).toMatchObject({
			employee_id: employeeId,
			basic: '50000.00',
			hra: '20000.00',
			// The unknown special_allowance earning buckets deterministically.
			other_allowances: '5000.00',
			pf_employee: '6000.00',
			// The unknown recovery deduction buckets deterministically.
			other_deductions: '1000.00',
			pf_employer: '7200.00',
			gratuity: '2400.00',
			total_earnings: '75000.00',
			total_deductions: '7000.00',
			net_pay: '68000.00',
			total_employer_contributions: '9600.00',
			employer_cost: '84600.00',
			payment_status: 'pending',
			salary_profile_source: 'payroll_agreements',
			salary_type: 'monthly',
		});
		expect(String(slip?.month).slice(0, 10)).toBe('2026-06-01');
		expect(Number(slip?.salary_profile_id)).toBeGreaterThan(0);

		const stored = await readPayrollSlipProvenanceBySlipId(
			connection,
			createdSlipId
		);
		expect(stored?.payload.components.earnings.map(({ code }) => code)).toEqual(
			expect.arrayContaining(['basic', 'hra', 'special_allowance'])
		);
		expect(stored?.payload.totals).toMatchObject({
			grossPay: '75000',
			totalDeductions: '7000',
			netPay: '68000',
			employerContributionTotal: '9600',
			periodCtc: '84600',
		});

		expect(
			await countRows(
				`SELECT COUNT(*) AS n FROM employee_salary_payroll_use
				  WHERE employee_id = ? AND month = '2026-06-01'`,
				[employeeId]
			)
		).toBe(1);
		// The new durable use row advanced the legacy timeline exactly once.
		expect(await timelineVersion()).toBe(1);

		// Duplicate Employee+month fails closed on the unique key and the
		// caller's rollback leaves the committed June evidence untouched.
		await connection.beginTransaction();
		await expect(
			generatePayrollDraft(connection, {
				employeeId,
				month: '2026-06',
				companyKey: COMPANY_KEY,
				incomeTax: { kind: 'none' },
				recordedBy: ACTOR_ID,
			})
		).rejects.toThrowError(PayrollDraftGenerationError);
		await connection.rollback();
		expect(
			await countRows(
				`SELECT COUNT(*) AS n FROM payroll_slips WHERE employee_id = ? AND month = '2026-06-01'`,
				[employeeId]
			)
		).toBe(1);
		expect(
			await countRows(
				`SELECT COUNT(*) AS n FROM payroll_slip_provenance WHERE employee_id = ? AND month = '2026-06-01'`,
				[employeeId]
			)
		).toBe(1);
		expect(await timelineVersion()).toBe(1);

		// A blocked preview (December 2025 precedes both the agreement and
		// employment) writes no slip, provenance, or use row.
		await connection.beginTransaction();
		const blocked = await generatePayrollDraft(connection, {
			employeeId,
			month: '2025-12',
			companyKey: COMPANY_KEY,
			incomeTax: { kind: 'none' },
			recordedBy: ACTOR_ID,
		});
		await connection.commit();
		expect(blocked.kind).toBe('blocked');
		if (blocked.kind === 'blocked') {
			expect(blocked.blockers.length).toBeGreaterThan(0);
		}
		expect(
			await countRows(
				`SELECT COUNT(*) AS n FROM payroll_slips WHERE employee_id = ? AND month = '2025-12-01'`,
				[employeeId]
			)
		).toBe(0);
		expect(
			await countRows(
				`SELECT COUNT(*) AS n FROM employee_salary_payroll_use WHERE employee_id = ? AND month = '2025-12-01'`,
				[employeeId]
			)
		).toBe(0);

		// Rolling back a generation transaction leaves no partial rows and
		// does not advance the timeline a second time.
		await connection.beginTransaction();
		const july = await generatePayrollDraft(connection, {
			employeeId,
			month: '2026-07',
			companyKey: COMPANY_KEY,
			incomeTax: { kind: 'none' },
			recordedBy: ACTOR_ID,
		});
		expect(july.kind).toBe('created');
		await connection.rollback();
		expect(
			await countRows(
				`SELECT COUNT(*) AS n FROM payroll_slips WHERE employee_id = ? AND month = '2026-07-01'`,
				[employeeId]
			)
		).toBe(0);
		expect(
			await countRows(
				`SELECT COUNT(*) AS n FROM payroll_slip_provenance WHERE employee_id = ? AND month = '2026-07-01'`,
				[employeeId]
			)
		).toBe(0);
		expect(
			await countRows(
				`SELECT COUNT(*) AS n FROM employee_salary_payroll_use WHERE employee_id = ? AND month = '2026-07-01'`,
				[employeeId]
			)
		).toBe(0);
		expect(await timelineVersion()).toBe(1);
	}, 30_000);
});
