import { randomUUID } from 'node:crypto';
import {
	createConnection,
	type Connection,
	type ResultSetHeader,
	type RowDataPacket,
} from 'mysql2/promise';
import { expect, it, vi } from 'vitest';
import { applyDrizzleMigrations } from '../../../scripts/db-migrations';
import { resolveSafetyTarget } from '../../../scripts/leads-integration/support';
import {
	createDraftPayrollRun,
	payrollPeriod,
	findPayrollRun,
	findMonthSlips,
} from '@/app/api/payroll/_lib/payroll-run';
import {
	calculateEmployeePayroll,
	generateMonthlyPayroll,
	generatePayrollSlip,
} from '@/utils/payroll-calculator';
import {
	approveFrappeTimesheet,
	saveReviewedFrappeTerms,
} from './frappe-input-store';
import { formatStatutoryFile } from './frappe-statutory-files';
import { loadFrappeTaxHistory } from './frappe-history';
import {
	submitFrappeSlips,
	cancelFrappeSubmittedSlips,
} from './frappe-submission';
import { recordFrappePayrollCorrection } from './frappe-corrections';
import {
	buildFrappePayrollAccrualJournals,
	cancelFrappePayrollJournals,
	persistFrappePayrollJournals,
} from './frappe-journal';

const month = '2026-09-01';

async function employee(
	db: Connection,
	key: string,
	salaryType: string,
	employerCost: number | null = 30_000,
	stdWorkingDays = 26
) {
	const [employeeRow] = await db.execute<ResultSetHeader>(
		`INSERT INTO employees (employee_id, first_name, last_name, email, hire_date, joining_date, status, employee_type, uan) VALUES (?, 'Audit', ?, ?, ?, ?, 'active', 'Permanent', '100100100100')`,
		[key, key, `${key}@test.invalid`, month, month]
	);
	const [profile] = await db.execute<ResultSetHeader>(
		`INSERT INTO employee_salary_profile (employee_id, effective_from, salary_type, employer_cost, std_working_days) VALUES (?, ?, ?, ?, ?)`,
		[employeeRow.insertId, month, salaryType, employerCost, stdWorkingDays]
	);
	return { employeeId: employeeRow.insertId, profileId: profile.insertId };
}

it.skipIf(process.env.ACCENT_PAYROLL_DB_TEST !== '1')(
	'migrates and prices monthly, hourly, explicit zero and profile-derived pay in one real-MariaDB run',
	async () => {
		const name = `accent_integration_payroll_${randomUUID().replaceAll('-', '')}`;
		const { host, port, user, password } = resolveSafetyTarget({
			...process.env,
			INTEGRATION_DB_NAME: name,
		});
		const connectionOptions = {
			host,
			port,
			user,
			password,
			dateStrings: true,
		} as const;
		const admin = await createConnection(connectionOptions);
		let db: Connection | undefined;
		let created = false;
		try {
			const [[server]] = await admin.query<RowDataPacket[]>(
				'SELECT VERSION() AS version'
			);
			expect(server.version).toMatch(/^10\.11\..*MariaDB/);
			await admin.query(
				'CREATE DATABASE ?? CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci',
				[name]
			);
			created = true;
			db = await createConnection({ ...connectionOptions, database: name });
			await applyDrizzleMigrations(db, process.cwd());
			await db.query('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED');
			const [reviewer] = await db.execute<ResultSetHeader>(
				`INSERT INTO users (username, password_hash) VALUES ('parity-reviewer', 'not-a-login')`
			);
			const monthly = await employee(db, 'ParityMonthly', 'monthly');
			const hourly = await employee(db, 'ParityHourly', 'contract');
			const zero = await employee(db, 'ParityZero', 'hourly');
			const derivedMonthly = await employee(
				db,
				'ParityDerivedMonthly',
				'monthly',
				30_000
			);
			const liveHourly = await employee(
				db,
				'ParityLiveHourly',
				'hourly',
				26_000,
				21
			);
			const missing = await employee(db, 'ParityMissingCtc', 'monthly', null);
			const monthlyTerms = {
				basis: 'monthly',
				components: [
					{ name: 'Basic', abbreviation: 'B', type: 'earning', amount: 20_000 },
				],
			};
			const hourlyTerms = {
				basis: 'timesheet',
				hourlyRate: 500,
				hourlyComponent: 'Hourly Wages',
				components: [
					{ name: 'Hourly Wages', abbreviation: 'W', type: 'earning' },
				],
			};
			await db.beginTransaction();
			await saveReviewedFrappeTerms(
				db,
				{
					...monthly,
					terms: monthlyTerms,
					india: { enableEpf: true, epfApplicable: true, epsMember: true },
				},
				reviewer.insertId
			);
			for (const profile of [hourly, zero])
				await saveReviewedFrappeTerms(
					db,
					{ ...profile, terms: hourlyTerms },
					reviewer.insertId
				);
			await db.commit();
			await db.execute(
				`INSERT INTO user_activity_assignments (id, user_id, employee_id, activity_name, status, daily_entries) VALUES (?, ?, ?, 'Fixture', 'Completed', ?)`,
				[
					randomUUID(),
					reviewer.insertId,
					hourly.employeeId,
					JSON.stringify([{ date: '2026-09-15', hours: 7.5 }]),
				]
			);
			await db.execute(
				`INSERT INTO user_activity_assignments (id, user_id, employee_id, activity_name, status, daily_entries) VALUES (?, ?, ?, 'Fixture', 'Completed', ?)`,
				[
					randomUUID(),
					reviewer.insertId,
					liveHourly.employeeId,
					JSON.stringify([{ date: '2026-09-15', hours: 4 }]),
				]
			);
			await db.beginTransaction();
			expect(
				await approveFrappeTimesheet(
					db,
					{ employeeId: hourly.employeeId, month },
					reviewer.insertId
				)
			).toMatchObject({ hours: 7.5 });
			expect(
				await approveFrappeTimesheet(
					db,
					{ employeeId: zero.employeeId, month },
					reviewer.insertId
				)
			).toMatchObject({ hours: 0 });
			await db.commit();
			// Live changes do not change the submitted Payable Hours.
			await db.execute(
				`UPDATE user_activity_assignments SET daily_entries = ? WHERE employee_id = ?`,
				[JSON.stringify([{ date: '2026-09-15', hours: 12 }]), hourly.employeeId]
			);
			expect(
				(await calculateEmployeePayroll(monthly.employeeId, month, { db }))
					?.total_earnings
			).toBe(20_000);
			expect(
				(await calculateEmployeePayroll(hourly.employeeId, month, { db }))
					?.total_earnings
			).toBe(3750);
			expect(
				(
					await calculateEmployeePayroll(derivedMonthly.employeeId, month, {
						db,
					})
				)?.total_earnings
			).toBe(30_000);
			expect(
				(await calculateEmployeePayroll(liveHourly.employeeId, month, { db }))
					?.total_earnings
			).toBe(541.67);
			await expect(
				calculateEmployeePayroll(missing.employeeId, month, { db })
			).rejects.toMatchObject({ code: 'payroll_ctc_missing' });
			await db.beginTransaction();
			await createDraftPayrollRun(db, payrollPeriod(month));
			const run = await findPayrollRun(db, payrollPeriod(month), {
				forUpdate: true,
			});
			const result = await generateMonthlyPayroll(month, null, false, null, {
				db,
				payrollRunId: run.id,
				actorId: reviewer.insertId,
			});
			expect(result).toMatchObject({ success: 5, failed: 1 });
			expect(result.errors).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						employee_id: missing.employeeId,
						reason: 'payroll_ctc_missing',
					}),
				])
			);
			await db.commit();
			const [rows] = await db.execute<RowDataPacket[]>(
				'SELECT employee_id, total_earnings, pf_employee, payable_days, frappe_snapshot FROM payroll_slips WHERE month = ? ORDER BY employee_id',
				[month]
			);
			expect(rows.map((row) => [row.employee_id, row.total_earnings])).toEqual([
				[monthly.employeeId, '20000.00'],
				[hourly.employeeId, '3750.00'],
				[zero.employeeId, '0.00'],
				[derivedMonthly.employeeId, '30000.00'],
				[liveHourly.employeeId, '541.67'],
			]);
			expect(
				rows.find((row) => row.employee_id === monthly.employeeId)
			).toMatchObject({
				pf_employee: '2080.00',
			});
			const ecr = formatStatutoryFile(
				'ecr',
				rows.map((row) => ({
					identity: {
						employeeCode: String(row.employee_id),
						firstName: 'Audit',
						uan: '100100100100',
					},
					snapshot: row.frappe_snapshot,
				})),
				'2026-09',
				9
			);
			expect(ecr.body).toContain('#~#2080#~#');
			await db.beginTransaction();
			await expect(
				generatePayrollSlip(hourly.employeeId, month, { db })
			).rejects.toThrow('already exists');
			await db.rollback();
			const nextMonth = '2026-10-01';
			expect(
				(await calculateEmployeePayroll(monthly.employeeId, nextMonth, { db }))
					?.total_earnings
			).toBe(20_000);
			const submission = {
				month,
				runId: run.id,
				monthNumber: 9,
				year: 2026,
				performedBy: reviewer.insertId,
			};
			await db.beginTransaction();
			const monthSlips = await findMonthSlips(db, month);
			const partial = await submitFrappeSlips(db, {
				...submission,
				slips: monthSlips.map((slip: { employee_id: number }) =>
					slip.employee_id === zero.employeeId
						? { ...slip, net_pay: -100 }
						: slip
				),
			});
			expect(partial.submitted).toHaveLength(4);
			expect(partial.unsubmitted).toHaveLength(1);
			await db.commit();
			const partialHistory = await loadFrappeTaxHistory(db, nextMonth, [
				monthly.employeeId,
				hourly.employeeId,
				zero.employeeId,
			]);
			expect(partialHistory.get(monthly.employeeId)).toEqual([
				expect.objectContaining({ month, taxable_earnings: expect.anything() }),
			]);
			expect(
				Number(partialHistory.get(monthly.employeeId)?.[0]?.taxable_earnings)
			).toBe(20_000);
			expect(partialHistory.has(hourly.employeeId)).toBe(true);
			expect(partialHistory.has(zero.employeeId)).toBe(false);
			const afterPartial = await findMonthSlips(db, month);
			expect(
				afterPartial.filter(
					(slip: { frappe_submitted_at: string | null }) =>
						slip.frappe_submitted_at
				)
			).toHaveLength(4);
			await db.beginTransaction();
			expect(
				(await submitFrappeSlips(db, { ...submission, slips: afterPartial }))
					.submitted
			).toHaveLength(5);
			await db.commit();

			const source = monthSlips.find(
				(slip: { employee_id: number }) =>
					slip.employee_id === monthly.employeeId
			);
			// Fixture payment records a verified external receipt. It moves no money.
			await db.execute(
				`UPDATE payroll_slips SET payment_status = 'paid', payment_date = '2026-10-01' WHERE id = ?`,
				[source.id]
			);
			await db.beginTransaction();
			const command = {
				employeeId: monthly.employeeId,
				sourceSlipId: source.id,
				componentName: 'Basic',
				amount: 250,
				targetMonth: nextMonth,
				reason: 'Reviewed arrears',
				idempotencyKey: 'payroll-db-audit-1',
			};
			const correction = await recordFrappePayrollCorrection(
				db,
				command,
				reviewer.insertId
			);
			expect(
				(await recordFrappePayrollCorrection(db, command, reviewer.insertId))
					.replayed
			).toBe(true);
			await db.commit();
			await db.beginTransaction();
			await createDraftPayrollRun(db, payrollPeriod(nextMonth));
			const nextRun = await findPayrollRun(db, payrollPeriod(nextMonth), {
				forUpdate: true,
			});
			const nextSlip = await generatePayrollSlip(
				monthly.employeeId,
				nextMonth,
				{
					db,
					payrollRunId: nextRun.id,
					actorId: reviewer.insertId,
				}
			);
			expect(nextSlip).toMatchObject({
				total_earnings: 20_250,
				frappe_snapshot: { correctionIds: [correction.correction.id] },
			});
			const nextSubmission = {
				month: nextMonth,
				runId: nextRun.id,
				monthNumber: 10,
				year: 2026,
				performedBy: reviewer.insertId,
			};
			expect(
				(
					await submitFrappeSlips(db, {
						...nextSubmission,
						slips: await findMonthSlips(db, nextMonth),
					})
				).unsubmitted
			).toEqual([]);
			await db.commit();
			const [[consumed]] = await db.execute<RowDataPacket[]>(
				'SELECT status, consumed_by_slip_id FROM frappe_payroll_corrections WHERE id = ?',
				[correction.correction.id]
			);
			expect(consumed).toMatchObject({
				status: 'consumed',
				consumed_by_slip_id: nextSlip.id,
			});

			const books = buildFrappePayrollAccrualJournals({
				month: nextMonth,
				postingDate: '2026-10-31',
				slips: [
					{
						slipId: nextSlip.id,
						employeeId: monthly.employeeId,
						snapshot: nextSlip.frappe_snapshot,
					},
				],
				accounts: {
					earnings: { Basic: 'Salary expense' },
					deductions: { 'Provident Fund': 'PF payable' },
					employerContributions: {
						'Employer Provident Fund': {
							expenseAccount: 'PF expense',
							liabilityAccount: 'PF payable',
						},
						'Employer Pension Scheme': {
							expenseAccount: 'PF expense',
							liabilityAccount: 'PF payable',
						},
						'Employees Deposit Linked Insurance': {
							expenseAccount: 'PF expense',
							liabilityAccount: 'PF payable',
						},
						'EPF Admin Charges': {
							expenseAccount: 'PF expense',
							liabilityAccount: 'PF payable',
						},
					},
					payrollPayableAccount: 'Salary payable',
				},
			});
			await db.beginTransaction();
			const saved = await persistFrappePayrollJournals(
				db,
				[books.accrual],
				reviewer.insertId
			);
			expect(saved[0]).toMatchObject({ revision: 1, existing: false });
			expect(
				(
					await persistFrappePayrollJournals(
						db,
						[books.accrual],
						reviewer.insertId
					)
				)[0]
			).toMatchObject({ revision: 1, existing: true });
			expect(await cancelFrappePayrollJournals(db, nextMonth)).toBe(1);
			expect(
				(
					await persistFrappePayrollJournals(
						db,
						[books.accrual],
						reviewer.insertId
					)
				)[0]
			).toMatchObject({ revision: 2, existing: false });
			expect(await cancelFrappeSubmittedSlips(db, nextSubmission)).toHaveLength(
				1
			);
			await db.commit();
			const [[detached]] = await db.execute<RowDataPacket[]>(
				'SELECT status, consumed_by_slip_id FROM frappe_payroll_corrections WHERE id = ?',
				[correction.correction.id]
			);
			expect(detached).toMatchObject({
				status: 'pending',
				consumed_by_slip_id: null,
			});
		} finally {
			try {
				await db?.end();
			} finally {
				try {
					if (created) await admin.query('DROP DATABASE ??', [name]);
				} finally {
					await admin.end();
				}
			}
		}
	},
	90_000
);
