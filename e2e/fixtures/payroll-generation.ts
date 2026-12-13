/**
 * Disposable fixture for the #510 draft-generation browser/MariaDB journey.
 *
 * One month holds three Payroll Employees whose Salary Profiles are bounded
 * to that month:
 *
 * - a monthly-basis Employee with explicit Monthly earnings and an Overtime
 *   rate (its employer_cost/CTC is deliberately unrelated, so generation can
 *   only price the explicit terms);
 * - an hourly-basis Employee with an explicit Hourly wage and Overtime rate
 *   and one 10-hour working day (8 regular + 2 overtime hours);
 * - a CTC-only Employee with no explicit Pay Basis terms, who must be named
 *   as blocked while the other two still generate.
 *
 * Every Employee has valid time evidence for the month: an authored Present
 * Attendance Record per working day plus project Daily Entries at the same
 * minutes, so both the monthly preview (payable days) and the overtime
 * preview (project minutes) are ready without any confirmation step.
 *
 * Every Salary Profile explicitly records statutory eligibility as not
 * applicable (PF, ESIC, PT, MLWF, retention, insurance, bonus and incentive
 * all off; TDS 0%), so generation prices the explicit Pay Basis terms
 * without needing a Basic+DA PF wage base. The production PF guard blocks
 * PF-applicable profiles with no Basic+DA component instead of guessing
 * one from earnings or CTC, so these fixtures must not flip PF on without
 * also recording Basic/DA earning components.
 *
 * Money and minutes are authored literals. February, June and December are
 * excluded from the month pool (February professional-tax and June/December
 * MLWF rules are unit-owned; this journey proves generation, not slabs).
 *
 * Months are reserved in 2042-2044, outside the salary-profile (2032-2035),
 * payroll-operations (2036-2041), zero-CTC (2045-01) and time-review
 * (2046-02) windows. Every row is tracked by primary key; cleanup deletes
 * only this fixture's rows and is safe after a partial seed.
 */
import { createHash, randomUUID } from 'node:crypto';
import type {
	Connection,
	ResultSetHeader,
	RowDataPacket,
} from 'mysql2/promise';
import { fitIdentifier } from '../../scripts/e2e/contracts.ts';
import { createJourneyUser, type JourneyUser } from './journey-user.ts';

const FIXTURE_YEARS = [2042, 2043, 2044] as const;
const FIXTURE_MONTHS = [1, 3, 4, 5, 7, 8, 9, 10, 11] as const;
const EMPLOYEE_CODE_PREFIX = 'E2E510';

export const GENERATION_MONTHLY_EARNINGS = 40000;
export const GENERATION_HOURLY_WAGE = 200;
export const GENERATION_OVERTIME_RATE = 300;
/** Deliberately unrelated CTC on the monthly agreement: never a pay source. */
export const GENERATION_MONTHLY_UNRELATED_CTC = 123456;
export const GENERATION_HOURLY_UNRELATED_CTC = 654321;
export const GENERATION_CTC_ONLY_AMOUNT = 50000;
/** The hourly Employee works 10 hours on the first working day. */
export const GENERATION_OVERTIME_MINUTES = 120;

export interface PayrollGenerationEmployee {
	id: number;
	code: string;
	name: string;
	profileId: number;
}

export interface PayrollGenerationFixture {
	namespace: string;
	/** First of the generation month, `YYYY-MM-01`. */
	month: string;
	monthSlug: string;
	runId: number;
	operator: JourneyUser;
	monthly: PayrollGenerationEmployee;
	hourly: PayrollGenerationEmployee & {
		workingDayCount: number;
		regularMinutes: number;
		regularAmount: number;
		overtimeAmount: number;
	};
	ctcOnly: PayrollGenerationEmployee;
	dispose(): Promise<void>;
}

export interface PayrollGenerationSlipRow {
	id: number;
	employeeId: number;
	month: string | null;
	paymentStatus: string | null;
	totalEarnings: number | null;
	netPay: number | null;
	salaryProfileId: number | null;
	salaryProfileSource: string | null;
	salaryType: string | null;
	ctcUsed: number | null;
	adjustmentAmount: number | null;
	calculationSnapshot: Record<string, unknown> | null;
}

export interface PayrollGenerationState {
	slips: PayrollGenerationSlipRow[];
	useCountByEmployee: Map<number, number>;
	profileTerms: Map<
		number,
		{
			payBasis: string | null;
			monthlyEarnings: number | null;
			hourlyWage: number | null;
			overtimeRate: number | null;
		}
	>;
}

/** Company weekly-off rule mirrored for fixture dates (Sundays, 2nd/4th Saturdays). */
export function isFixtureWeeklyOff(date: string): boolean {
	const dayInMonth = Number(date.slice(8, 10));
	const instant = new Date(`${date}T00:00:00Z`);
	const weekday = instant.getUTCDay();
	if (weekday !== 6) return weekday === 0;
	const saturdayOfMonth = Math.ceil(dayInMonth / 7);
	return saturdayOfMonth === 2 || saturdayOfMonth === 4;
}

export function fixtureWorkingDays(monthDate: string): string[] {
	const [year, monthNumber] = monthDate.slice(0, 7).split('-').map(Number);
	const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	const days: string[] = [];
	for (let day = 1; day <= lastDay; day++) {
		const date = `${monthDate.slice(0, 7)}-${String(day).padStart(2, '0')}`;
		if (!isFixtureWeeklyOff(date)) days.push(date);
	}
	return days;
}

/**
 * Seed ready time evidence for one Employee over the working days of a month
 * from `fromDate` onwards: a Present attendance row plus a project Daily
 * Entry per day. `minutesByDate` overrides the 480-minute working day.
 */
export async function seedPayrollTimeEvidence(
	connection: Connection,
	input: {
		employeeId: number;
		userId: number;
		monthDate: string;
		fromDate?: string;
		minutesByDate?: ReadonlyMap<string, number>;
	}
): Promise<string[]> {
	const fromDate = input.fromDate ?? input.monthDate;
	const days = fixtureWorkingDays(input.monthDate).filter(
		(date) => date >= fromDate
	);
	if (days.length === 0) {
		throw new Error('[payroll-generation] no working days to seed time for');
	}
	const attendanceRows: string[] = [];
	const attendanceParams: Array<number | string> = [];
	for (const date of days) {
		attendanceRows.push('(?, ?, ?, 0, 0, 0)');
		attendanceParams.push(input.employeeId, date, 'P');
	}
	await connection.execute(
		`INSERT INTO employee_attendance (
        employee_id, attendance_date, status, overtime_hours, is_weekly_off,
        is_holiday
      ) VALUES ${attendanceRows.join(', ')}`,
		attendanceParams
	);
	const entries = days.map((date) => ({
		date,
		hours: (input.minutesByDate?.get(date) ?? 480) / 60,
	}));
	await connection.execute(
		`INSERT INTO user_activity_assignments (
        id, user_id, employee_id, project_id, activity_name, status,
        daily_entries, start_date
      ) VALUES (?, ?, ?, NULL, ?, 'In Progress', ?, ?)`,
		[
			randomUUID(),
			input.userId,
			input.employeeId,
			`E2E510 generation fixture ${input.employeeId}`,
			JSON.stringify(entries),
			input.monthDate,
		]
	);
	return days;
}

export async function seedPayrollGenerationFixture(
	connection: Connection,
	namespace: string
): Promise<PayrollGenerationFixture> {
	const fixtureNamespace = namespace.trim();
	if (!fixtureNamespace) {
		throw new Error('[payroll-generation] namespace must not be empty.');
	}

	let operator: JourneyUser | null = null;
	let runId: number | null = null;
	const employeeIds: number[] = [];
	try {
		operator = await createJourneyUser(
			connection,
			`${fixtureNamespace}-gen-operator`,
			['payroll:read', 'payroll:create', 'payroll:update'],
			{ admin: true }
		);
		const allocated = await allocateMonth(connection, fixtureNamespace);
		runId = allocated.runId;
		const monthDate = allocated.monthDate;
		const key = sha256(fixtureNamespace).slice(0, 8);

		const monthly = await seedEmployee(
			connection,
			fixtureNamespace,
			key,
			'MO',
			`Monthly-${key}`,
			monthDate
		);
		employeeIds.push(monthly.id);
		const monthlyProfileId = await seedProfile(connection, {
			employeeId: monthly.id,
			monthDate,
			salaryType: 'monthly',
			payBasis: 'monthly',
			monthlyEarnings: GENERATION_MONTHLY_EARNINGS,
			hourlyWage: null,
			overtimeRate: GENERATION_OVERTIME_RATE,
			employerCost: GENERATION_MONTHLY_UNRELATED_CTC,
		});
		const monthlyDays = await seedPayrollTimeEvidence(connection, {
			employeeId: monthly.id,
			userId: operator.userId,
			monthDate,
		});

		const hourly = await seedEmployee(
			connection,
			fixtureNamespace,
			key,
			'HO',
			`Hourly-${key}`,
			monthDate
		);
		employeeIds.push(hourly.id);
		const hourlyProfileId = await seedProfile(connection, {
			employeeId: hourly.id,
			monthDate,
			salaryType: 'hourly',
			payBasis: 'hourly',
			monthlyEarnings: null,
			hourlyWage: GENERATION_HOURLY_WAGE,
			overtimeRate: GENERATION_OVERTIME_RATE,
			employerCost: GENERATION_HOURLY_UNRELATED_CTC,
		});
		const overtimeDate = monthlyDays[0];
		const hourlyDays = await seedPayrollTimeEvidence(connection, {
			employeeId: hourly.id,
			userId: operator.userId,
			monthDate,
			minutesByDate: new Map([
				[overtimeDate, 480 + GENERATION_OVERTIME_MINUTES],
			]),
		});

		const ctcOnly = await seedEmployee(
			connection,
			fixtureNamespace,
			key,
			'CO',
			`CtcOnly-${key}`,
			monthDate
		);
		employeeIds.push(ctcOnly.id);
		const ctcOnlyProfileId = await seedProfile(connection, {
			employeeId: ctcOnly.id,
			monthDate,
			salaryType: 'monthly',
			payBasis: null,
			monthlyEarnings: null,
			hourlyWage: null,
			overtimeRate: null,
			employerCost: GENERATION_CTC_ONLY_AMOUNT,
		});
		await seedPayrollTimeEvidence(connection, {
			employeeId: ctcOnly.id,
			userId: operator.userId,
			monthDate,
		});

		const workingDayCount = hourlyDays.length;
		let disposed = false;
		return {
			namespace: fixtureNamespace,
			month: monthDate,
			monthSlug: monthDate.slice(0, 7),
			runId: allocated.runId,
			operator,
			monthly: { ...monthly, profileId: monthlyProfileId },
			hourly: {
				...hourly,
				profileId: hourlyProfileId,
				workingDayCount,
				regularMinutes: workingDayCount * 480,
				regularAmount: workingDayCount * 8 * GENERATION_HOURLY_WAGE,
				overtimeAmount:
					(GENERATION_OVERTIME_MINUTES / 60) * GENERATION_OVERTIME_RATE,
			},
			ctcOnly: { ...ctcOnly, profileId: ctcOnlyProfileId },
			async dispose(): Promise<void> {
				if (disposed) return;
				await disposeOwned(connection, {
					runId: allocated.runId,
					employeeIds,
					operator,
				});
				disposed = true;
			},
		};
	} catch (error) {
		await disposeOwned(connection, {
			runId,
			employeeIds,
			operator,
		}).catch(() => undefined);
		throw error;
	}
}

export async function readPayrollGenerationState(
	connection: Connection,
	fixture: PayrollGenerationFixture
): Promise<PayrollGenerationState> {
	const employees = [fixture.monthly, fixture.hourly, fixture.ctcOnly];
	const employeeIds = employees.map((employee) => employee.id);
	const placeholders = employeeIds.map(() => '?').join(', ');

	interface SlipReadRow extends RowDataPacket {
		id: number;
		employee_id: number;
		month: string | null;
		payment_status: string | null;
		total_earnings: string | number | null;
		net_pay: string | number | null;
		salary_profile_id: number | null;
		salary_profile_source: string | null;
		salary_type: string | null;
		ctc_used: string | number | null;
		adjustment_amount: string | number | null;
		calculation_snapshot: unknown;
	}
	const [slipRows] = await connection.execute<SlipReadRow[]>(
		`SELECT id, employee_id, month, payment_status, total_earnings, net_pay,
            salary_profile_id, salary_profile_source, salary_type, ctc_used,
            adjustment_amount, calculation_snapshot
       FROM payroll_slips
      WHERE employee_id IN (${placeholders})
      ORDER BY employee_id, id`,
		employeeIds
	);

	interface UseReadRow extends RowDataPacket {
		employee_id: number;
		total: number | string;
	}
	const [useRows] = await connection.execute<UseReadRow[]>(
		`SELECT employee_id, COUNT(*) AS total
       FROM employee_salary_payroll_use
      WHERE employee_id IN (${placeholders})
      GROUP BY employee_id`,
		employeeIds
	);

	interface ProfileReadRow extends RowDataPacket {
		id: number;
		pay_basis: string | null;
		monthly_earnings: string | number | null;
		hourly_wage: string | number | null;
		overtime_rate: string | number | null;
	}
	const [profileRows] = await connection.execute<ProfileReadRow[]>(
		`SELECT id, pay_basis, monthly_earnings, hourly_wage, overtime_rate
       FROM employee_salary_profile
      WHERE id IN (?, ?, ?)
      ORDER BY id`,
		employees.map((employee) => employee.profileId)
	);

	return {
		slips: slipRows.map((row) => ({
			id: Number(row.id),
			employeeId: Number(row.employee_id),
			month: dateOnly(row.month),
			paymentStatus: textOrNull(row.payment_status),
			totalEarnings: nullableNumber(row.total_earnings),
			netPay: nullableNumber(row.net_pay),
			salaryProfileId: nullableInteger(row.salary_profile_id),
			salaryProfileSource: textOrNull(row.salary_profile_source),
			salaryType: textOrNull(row.salary_type),
			ctcUsed: nullableNumber(row.ctc_used),
			adjustmentAmount: nullableNumber(row.adjustment_amount),
			calculationSnapshot: parseJsonObject(row.calculation_snapshot),
		})),
		useCountByEmployee: new Map(
			useRows.map((row) => [Number(row.employee_id), Number(row.total)])
		),
		profileTerms: new Map(
			profileRows.map((row) => [
				Number(row.id),
				{
					payBasis: textOrNull(row.pay_basis),
					monthlyEarnings: nullableNumber(row.monthly_earnings),
					hourlyWage: nullableNumber(row.hourly_wage),
					overtimeRate: nullableNumber(row.overtime_rate),
				},
			])
		),
	};
}

/** Change one agreement's explicit monthly earnings directly (stale-draft setup). */
export async function setMonthlyEarnings(
	connection: Connection,
	profileId: number,
	monthlyEarnings: number | null
): Promise<void> {
	await connection.execute(
		`UPDATE employee_salary_profile
        SET monthly_earnings = ?
      WHERE id = ?`,
		[monthlyEarnings, profileId]
	);
}

/* ── seed internals ────────────────────────────────────────────────── */

async function allocateMonth(
	connection: Connection,
	namespace: string
): Promise<{ monthDate: string; runId: number }> {
	const slots: Array<{ year: number; month: number }> = [];
	for (const year of FIXTURE_YEARS) {
		for (const month of FIXTURE_MONTHS) slots.push({ year, month });
	}
	const start = Number.parseInt(sha256(namespace).slice(0, 8), 16) % slots.length;
	const ordered = slots.slice(start).concat(slots.slice(0, start));
	for (const slot of ordered) {
		const monthDate = `${slot.year}-${String(slot.month).padStart(2, '0')}-01`;
		try {
			const [result] = await connection.execute<ResultSetHeader>(
				`INSERT INTO payroll_runs (
            month, year, run_number, status, total_employees, total_gross,
            total_deductions, total_net_pay, total_employer_contribution, remarks
          ) VALUES (?, ?, 1, 'draft', 0, 0, 0, 0, 0, ?)`,
				[slot.month, slot.year, `[payroll-generation ${namespace}] disposable fixture`]
			);
			return { monthDate, runId: Number(result.insertId) };
		} catch (error) {
			if (isDuplicateKey(error)) continue;
			throw error;
		}
	}
	throw new Error(
		`[payroll-generation] no free fixture month is available for ${namespace}.`
	);
}

async function seedEmployee(
	connection: Connection,
	namespace: string,
	key: string,
	codeSuffix: string,
	lastName: string,
	monthDate: string
): Promise<{ id: number; code: string; name: string }> {
	const code = fitIdentifier(`${EMPLOYEE_CODE_PREFIX}-${key}-${codeSuffix}`, 20);
	const name = `E2E510 ${lastName}`;
	const email = `${fitIdentifier(`${namespace}-${codeSuffix}`, 80).toLowerCase()}@e2e.invalid`;
	const [year, monthNumber] = monthDate.slice(0, 7).split('-').map(Number);
	const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	const monthEnd = `${monthDate.slice(0, 7)}-${String(lastDay).padStart(2, '0')}`;
	// Employment is bounded to the fixture month so a parallel worker's
	// roster for another month never inherits this Employee.
	const [result] = await connection.execute<ResultSetHeader>(
		`INSERT INTO employees (
        employee_id, first_name, last_name, email, position, department,
        hire_date, joining_date, exit_date, status, employee_type, grade,
        designation, company_name, isDelete
      ) VALUES (?, 'E2E510', ?, ?, 'Generation Fixture', 'Payroll QA',
                ?, ?, ?, 'active', 'Payroll', 'E2E', 'Generation Fixture',
                'Accent Techno Solutions Pvt Ltd', 0)`,
		[code, lastName, email, monthDate, monthDate, monthEnd]
	);
	return { id: Number(result.insertId), code, name };
}

async function seedProfile(
	connection: Connection,
	input: {
		employeeId: number;
		monthDate: string;
		salaryType: string;
		payBasis: 'monthly' | 'hourly' | null;
		monthlyEarnings: number | null;
		hourlyWage: number | null;
		overtimeRate: number | null;
		employerCost: number;
	}
): Promise<number> {
	const [year, monthNumber] = input.monthDate.slice(0, 7).split('-').map(Number);
	const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	const monthEnd = `${input.monthDate.slice(0, 7)}-${String(lastDay).padStart(2, '0')}`;
	// Flag tail in column order: PF, ESIC, PT, MLWF, retention, insurance,
	// bonus and incentive explicitly not applicable, then TDS 0% and manual
	// override off. PF in particular must stay off: no Basic/DA earning
	// component is recorded on these profiles, so an applicable PF would
	// block generation at the PF wage-base guard.
	const [result] = await connection.execute<ResultSetHeader>(
		`INSERT INTO employee_salary_profile (
        employee_id, employer_cost, gross, gross_salary,
        std_hours_per_day, std_working_days, da_year,
        effective_from, effective_to, is_active, salary_type, pl_total,
        pay_basis, monthly_earnings, hourly_wage, overtime_rate,
        pf_applicable, esic_applicable, pt_applicable, mlwf_applicable,
        retention_applicable, insurance_applicable, bonus_applicable,
        incentive_applicable, tds_percentage, is_manual_override,
        cancelled_at, cancelled_by, cancelled_reason
      ) VALUES (?, ?, ?, ?, 8.0, 26, ?, ?, ?, 1, ?, 21, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL)`,
		[
			input.employeeId,
			input.employerCost,
			input.employerCost,
			input.employerCost,
			year,
			input.monthDate,
			monthEnd,
			input.salaryType,
			input.payBasis,
			input.monthlyEarnings,
			input.hourlyWage,
			input.overtimeRate,
		]
	);
	return Number(result.insertId);
}

async function disposeOwned(
	connection: Connection,
	owned: {
		runId: number | null;
		employeeIds: number[];
		operator: JourneyUser | null;
	}
): Promise<void> {
	try {
		await connection.beginTransaction();
		try {
			if (owned.employeeIds.length > 0) {
				const placeholders = owned.employeeIds.map(() => '?').join(', ');
				await connection.execute(
					`DELETE FROM payroll_audit_logs
          WHERE employee_id IN (${placeholders})`,
					owned.employeeIds
				);
				for (const table of [
					'employee_salary_payroll_use',
					'payroll_slips',
					'payroll_time_reviews',
					'user_activity_assignments',
					'employee_attendance',
					'employee_salary_profile',
					'employee_salary_timelines',
					'employees',
				]) {
					await connection.execute(
						`DELETE FROM ${table} WHERE employee_id IN (${placeholders})`,
						owned.employeeIds
					);
				}
			}
			if (owned.runId !== null) {
				await connection.execute('DELETE FROM payroll_runs WHERE id = ?', [
					owned.runId,
				]);
			}
			await connection.commit();
		} catch (error) {
			await connection.rollback().catch(() => undefined);
			throw error;
		}
	} finally {
		await owned.operator?.dispose();
	}
}

/* ── small helpers ─────────────────────────────────────────────────── */

function sha256(value: string): string {
	return createHash('sha256').update(value).digest('hex');
}

function isDuplicateKey(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) return false;
	const candidate = error as { errno?: unknown; code?: unknown };
	return candidate.errno === 1062 || candidate.code === 'ER_DUP_ENTRY';
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
	if (value === null || value === undefined) return null;
	let parsed: unknown = value;
	if (typeof value === 'string') {
		try {
			parsed = JSON.parse(value);
		} catch {
			return null;
		}
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		return null;
	}
	return parsed as Record<string, unknown>;
}

function nullableNumber(value: unknown): number | null {
	if (value === null || value === undefined) return null;
	const number = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(number) ? number : null;
}

function nullableInteger(value: unknown): number | null {
	if (value === null || value === undefined) return null;
	const number = Number(value);
	return Number.isInteger(number) ? number : null;
}

function textOrNull(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	const text = String(value);
	return text.length > 0 ? text : null;
}

function dateOnly(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) return value.toISOString().slice(0, 10);
	const text = String(value);
	return text.length >= 10 ? text.slice(0, 10) : text;
}

