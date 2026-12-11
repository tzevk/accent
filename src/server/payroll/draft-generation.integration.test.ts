import { createPool, type Pool, type PoolConnection } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	generatePayrollDraft,
	PayrollDraftGenerationError,
} from './draft-generation';
import {
	generateActivatedPayrollSlip,
	resolvePayrollFrappeStartMonth,
	resolvePayrollGenerationActivation,
} from './generation-wiring';
import { readPayrollSlipProvenanceBySlipId } from './slip-provenance';
import { runStatutoryPayrollEvidenceCommand } from '../payroll-statutory-evidence/index';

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
 * leaves no partial slip, provenance, or use rows behind. A second
 * sequential scenario proves the activated path on the same migrated
 * schema: PAYROLL_FRAPPE_START_MONTH (set only inside this enabled
 * suite's beforeAll and restored in afterAll) gates
 * resolvePayrollGenerationActivation (periods before the earliest
 * recorded provenance stay legacy, at/after it a removed setting fails
 * closed as payroll_activation_removed, malformed fails closed, start
 * month found on the recorded settings row), and
 * generateActivatedPayrollSlip creates the seeded agreement's May 2027
 * slip from the stored statutory selection's inline Payroll Period,
 * with persisted provenance/use, an already-exists duplicate, the June
 * 2026 slip figures immutable, and the legacy profile table untouched.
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
const ACTIVATION_START_MONTH = '2027-04';
const ORIGINAL_START_MONTH = process.env.PAYROLL_FRAPPE_START_MONTH;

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
		// Activated-path decision for the second scenario only; restored
		// in afterAll and unreachable when this suite is skipped.
		process.env.PAYROLL_FRAPPE_START_MONTH = ACTIVATION_START_MONTH;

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
		// Stored reviewed selection carrying its explicit inline Payroll
		// Period for the activated scenario (May 2027 slip).
		await connection.execute(
			`INSERT INTO payroll_statutory_selections
				(company_key, effective_from, effective_to,
				 payroll_period_start_date, payroll_period_end_date,
				 tax_slab_name, taxable_earning_codes, tds_component_code,
				 tds_precision, tds_depends_on_payment_days, component_names,
				 reviewed_by, reviewed_at, version)
			 VALUES (?, '2027-04-01', NULL, '2027-04-01', '2028-03-31',
				'New Tax Regime: 2025-2026', JSON_ARRAY('basic'), 'INCOME_TAX',
				2, 0,
				JSON_OBJECT('basic', 'Basic', 'hra', 'House Rent Allowance',
				            'special_allowance', 'Special Allowance',
				            'pf', 'Provident Fund', 'recovery', 'Recovery',
				            'pf_employer', 'Employer Provident Fund',
				            'gratuity', 'Gratuity'),
				?, '2026-01-02 10:00:00', 1)`,
			[COMPANY_KEY, ACTOR_ID]
		);
		// Reviewed explicit-zero opening evidence for April 2027, the one
		// covered month before the activated May 2027 slip.
		await connection.beginTransaction();
		try {
			const recordedOpening = await runStatutoryPayrollEvidenceCommand(
				connection,
				{
					operation: 'reviewOpeningFigures',
					employeeId,
					fiscalYearStart: '2027-04-01',
					target: null,
					openings: {
						taxableEarningsOpening: {
							amount: '0',
							coversFromMonth: '2027-04-01',
							coversThroughMonth: '2027-04-01',
						},
						taxDeductedOpening: {
							amount: '0',
							coversFromMonth: '2027-04-01',
							coversThroughMonth: '2027-04-01',
						},
						professionalTaxOpening: null,
						otherIncomes: '0',
					},
				},
				ACTOR_ID
			);
			expect(recordedOpening.id).toBeGreaterThan(0);
			await connection.commit();
		} catch (error) {
			await connection.rollback();
			throw error;
		}
	}, 30_000);

	afterAll(async () => {
		if (!connection || !employeeId) return;
		if (ORIGINAL_START_MONTH === undefined) {
			delete process.env.PAYROLL_FRAPPE_START_MONTH;
		} else {
			process.env.PAYROLL_FRAPPE_START_MONTH = ORIGINAL_START_MONTH;
		}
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
			`DELETE FROM payroll_statutory_selections WHERE company_key = ?`,
			[COMPANY_KEY]
		);
		await connection.execute(
			`DELETE FROM payroll_statutory_openings WHERE employee_id = ?`,
			[employeeId]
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

	it('gates activation on PAYROLL_FRAPPE_START_MONTH and generates the activated May 2027 slip from stored evidence', async () => {
		const legacySnapshot = async (): Promise<string> => {
			const [createRows] = await pool.query(
				'SHOW CREATE TABLE `employee_salary_profile`'
			);
			const [rows] = await pool.query(
				'SELECT * FROM `employee_salary_profile` ORDER BY id ASC'
			);
			return JSON.stringify({ createRows, rows });
		};
		const slipRow = async (slipId: number) => {
			const [rows] = await pool.query(
				`SELECT month, employee_id, basic, hra, other_allowances, pf_employee,
						other_deductions, pf_employer, gratuity, total_earnings,
						total_deductions, net_pay, total_employer_contributions,
						employer_cost, payment_status, salary_profile_id,
						salary_profile_source, salary_type
				 FROM payroll_slips WHERE id = ?`,
				[slipId]
			);
			return (rows as Array<Record<string, unknown>>)[0];
		};
		const fullSlipJson = async (slipId: number): Promise<string> => {
			const [rows] = await pool.query(
				`SELECT * FROM payroll_slips WHERE id = ?`,
				[slipId]
			);
			return JSON.stringify(rows);
		};

		expect(resolvePayrollFrappeStartMonth()).toEqual({
			state: 'set',
			month: ACTIVATION_START_MONTH,
		});

		// Unset activation keeps the legacy path only for periods before
		// the earliest recorded provenance (June 2026, created above);
		// at/after it, removing the setting fails closed as removed.
		delete process.env.PAYROLL_FRAPPE_START_MONTH;
		await expect(
			resolvePayrollGenerationActivation(connection, '2026-05')
		).resolves.toEqual({ kind: 'missing' });
		const removedUnset = await resolvePayrollGenerationActivation(
			connection,
			'2027-05'
		);
		expect(removedUnset.kind).toBe('blocked');
		if (removedUnset.kind === 'blocked') {
			expect(removedUnset.code).toBe('payroll_activation_removed');
		}
		process.env.PAYROLL_FRAPPE_START_MONTH = ACTIVATION_START_MONTH;

		// A malformed deployment decision fails closed, never legacy.
		process.env.PAYROLL_FRAPPE_START_MONTH = '2027-4';
		const malformed = await resolvePayrollGenerationActivation(
			connection,
			'2027-05'
		);
		expect(malformed.kind).toBe('blocked');
		if (malformed.kind === 'blocked') {
			expect(malformed.code).toBe('payroll_activation_invalid');
		}
		process.env.PAYROLL_FRAPPE_START_MONTH = ACTIVATION_START_MONTH;

		// Pre-start periods strictly before the earliest recorded
		// provenance stay legacy even though the recorded settings row
		// covers them, and activated generation refuses there. June
		// 2026 itself already has recorded provenance, so a start month
		// moved past it fails closed as removed instead of repricing.
		await expect(
			resolvePayrollGenerationActivation(connection, '2026-05')
		).resolves.toEqual({ kind: 'missing' });
		const removedJune = await resolvePayrollGenerationActivation(
			connection,
			'2026-06'
		);
		expect(removedJune.kind).toBe('blocked');
		if (removedJune.kind === 'blocked') {
			expect(removedJune.code).toBe('payroll_activation_removed');
		}
		await connection.beginTransaction();
		await expect(
			generateActivatedPayrollSlip(connection, employeeId, '2026-05', {
				actorId: ACTOR_ID,
			})
		).rejects.toThrowError(/legacy calculator path/);
		await connection.rollback();
		expect(
			await countRows(
				`SELECT COUNT(*) AS n FROM payroll_slips WHERE employee_id = ? AND month = '2026-05-01'`,
				[employeeId]
			)
		).toBe(0);

		await expect(
			resolvePayrollGenerationActivation(connection, '2027-05')
		).resolves.toEqual({ kind: 'found', startMonth: ACTIVATION_START_MONTH });

		const legacyBefore = await legacySnapshot();
		const juneBefore = await fullSlipJson(createdSlipId);

		await connection.beginTransaction();
		let activatedSlipId = 0;
		try {
			const activated = await generateActivatedPayrollSlip(
				connection,
				employeeId,
				'2027-05',
				{ actorId: ACTOR_ID }
			);
			expect(activated.kind).toBe('created');
			if (activated.kind !== 'created') throw new Error('not created');
			activatedSlipId = activated.slipId;
			expect(activated.month).toBe('2027-05-01');
			await connection.commit();
		} catch (error) {
			await connection.rollback();
			throw error;
		}
		expect(activatedSlipId).toBeGreaterThan(0);

		const slip = await slipRow(activatedSlipId);
		expect(slip).toMatchObject({
			employee_id: employeeId,
			basic: '50000.00',
			hra: '20000.00',
			other_allowances: '5000.00',
			pf_employee: '6000.00',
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
		expect(String(slip?.month).slice(0, 10)).toBe('2027-05-01');

		const stored = await readPayrollSlipProvenanceBySlipId(
			connection,
			activatedSlipId
		);
		expect(stored?.payload.totals).toMatchObject({
			grossPay: '75000',
			totalDeductions: '7000',
			netPay: '68000',
			employerContributionTotal: '9600',
			periodCtc: '84600',
		});
		expect(stored?.payload.payBasis).toBe('monthly');
		expect(
			await countRows(
				`SELECT COUNT(*) AS n FROM employee_salary_payroll_use
				  WHERE employee_id = ? AND month = '2027-05-01'`,
				[employeeId]
			)
		).toBe(1);

		// A duplicate activated run reports already-exists and reprices
		// nothing: the May slip and the prior June slip stay immutable,
		// and the legacy profile table definition and rows are untouched.
		await connection.beginTransaction();
		const duplicate = await generateActivatedPayrollSlip(
			connection,
			employeeId,
			'2027-05',
			{ actorId: ACTOR_ID }
		);
		await connection.commit();
		expect(duplicate.kind).toBe('already_exists');
		expect(
			await countRows(
				`SELECT COUNT(*) AS n FROM payroll_slips WHERE employee_id = ? AND month = '2027-05-01'`,
				[employeeId]
			)
		).toBe(1);
		expect(await fullSlipJson(createdSlipId)).toBe(juneBefore);
		expect(await legacySnapshot()).toBe(legacyBefore);
	}, 30_000);
});
