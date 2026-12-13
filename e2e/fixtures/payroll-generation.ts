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
 * also recording Basic/DA earning components. The #511 evidence columns
 * are recorded too (Maharashtra employment state, PT/LWF exemption, EPS
 * and actual-PF-wage elections off), and every Employee carries an
 * explicit-zero income-tax opening for the tax period covering the
 * fixture month, so generation prices tax from recorded evidence (the
 * profile's explicit TDS 0%) instead of a missing-evidence guess.
 *
 * Employee codes, names, emails and the operator username carry a random
 * per-seed key, never only the per-worker namespace: the namespace is
 * shared by every test and retry on one worker, so deterministic codes
 * collided with a previous attempt's not-yet-disposed rows
 * (`Duplicate entry ... for key 'employee_id'` in CI).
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
import {
	incomeTaxEvidenceFingerprint,
	payrollTimeFingerprint,
} from '@/server/payroll-drafts';
import {
	statutoryEvidenceFingerprint,
	statutoryEvidenceOf,
} from '@/server/payroll-drafts/statutory';
import {
	loadPayrollTime,
	type PayrollTimeExecutor,
} from '@/server/payroll-time';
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

/**
 * #511 statutory evidence recorded on every fixture Salary Profile: a
 * Maharashtra employment state with PT and LWF recorded exempt, and the
 * EPS / actual-PF-wage / disability elections explicitly off. Gender and
 * date of birth stay null: with PF and PT not applicable (PT exempt),
 * no slab, EPS-age or senior-citizen rule reads them.
 */
export const GENERATION_STATUTORY_EVIDENCE = {
	employment_state: 'Maharashtra',
	employee_gender: null,
	date_of_birth: null,
	eps_member: 0,
	contribute_on_actual_pf_wage: 0,
	is_person_with_disability: 0,
	lwf_exempted: 1,
	pt_exempted: 1,
} as const;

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

/**
 * Record the explicit-zero income-tax opening for the tax period (from
 * April 1) covering `monthDate`, through the month before it (#512).
 * Explicit 0.00 figures are recorded evidence, never missing figures;
 * the profile's explicit TDS 0% stays the pricing method, and the
 * opening covers the corrections journey's previous-month paid slip so
 * the tax loader never sums a snapshot-less slip into its figures.
 */
export async function seedTaxOpening(
	connection: Connection,
	input: { employeeId: number; userId: number; monthDate: string }
): Promise<void> {
	const [year, monthNumber] = input.monthDate
		.slice(0, 7)
		.split('-')
		.map(Number);
	const periodYear = monthNumber >= 4 ? year : year - 1;
	const taxPeriodStart = `${periodYear}-04-01`;
	const previous = new Date(Date.UTC(year, monthNumber - 2, 1));
	const openingThrough = `${previous.getUTCFullYear()}-${String(
		previous.getUTCMonth() + 1
	).padStart(2, '0')}-01`;
	await connection.execute(
		`INSERT INTO payroll_tax_openings (
        employee_id, tax_period_start, tax_slab_name,
        opening_taxable_earnings, opening_tax_deducted, other_incomes,
        tds_exempt, opening_through_month, note, recorded_by
      ) VALUES (?, ?, NULL, 0, 0, 0, 0, ?, ?, ?)`,
		[
			input.employeeId,
			taxPeriodStart,
			openingThrough,
			'E2E510 explicit zero tax opening',
			input.userId,
		]
	);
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
		// Per-seed random key: the namespace alone is shared by every test
		// and retry on this worker, so codes derived only from it collide
		// with a previous attempt's rows on retry.
		const key = randomUUID().replaceAll('-', '').slice(0, 10);
		operator = await createJourneyUser(
			connection,
			`${fixtureNamespace}-gen-operator-${key}`,
			['payroll:read', 'payroll:create', 'payroll:update'],
			{ admin: true }
		);
		const allocated = await allocateMonth(connection, fixtureNamespace);
		runId = allocated.runId;
		const monthDate = allocated.monthDate;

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
		await seedTaxOpening(connection, {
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
		await seedTaxOpening(connection, {
			employeeId: hourly.id,
			userId: operator.userId,
			monthDate,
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
		await seedTaxOpening(connection, {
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

/**
 * Arrange the settled earlier month the corrections journey adjusts
 * from (#515): extend the monthly Employee's hire dates and profile
 * start into the month before the fixture month, seed that month's
 * Present attendance + project time evidence, and insert its PAID
 * Payroll Slip the way generation would have recorded it — the monthly
 * agreement's provenance, explicit zero statutory/TDS amounts (the
 * profile records every statutory flag not applicable and TDS 0%), and
 * a version-1 calculation snapshot whose statutory-evidence and
 * income-tax fingerprints come from the production helpers over the
 * recorded evidence. Returns the paid slip id. The fixture's own
 * dispose removes every row by employee id.
 */
export async function seedPaidPreviousMonthSlip(
	connection: Connection,
	fixture: PayrollGenerationFixture
): Promise<number> {
	const [year, monthNumber] = fixture.month.slice(0, 7).split('-').map(Number);
	const previous = new Date(Date.UTC(year, monthNumber - 2, 1));
	const previousMonth = `${previous.getUTCFullYear()}-${String(
		previous.getUTCMonth() + 1
	).padStart(2, '0')}-01`;
	const previousLastDay = new Date(
		Date.UTC(previous.getUTCFullYear(), previous.getUTCMonth() + 1, 0)
	).getUTCDate();
	const previousMonthEnd = `${previousMonth.slice(0, 7)}-${String(
		previousLastDay
	).padStart(2, '0')}`;
	const fixtureLastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	const fixtureMonthEnd = `${fixture.month.slice(0, 7)}-${String(
		fixtureLastDay
	).padStart(2, '0')}`;
	const monthly = fixture.monthly;

	await connection.execute(
		`UPDATE employees SET hire_date = ?, joining_date = ? WHERE id = ?`,
		[previousMonth, previousMonth, monthly.id]
	);
	await connection.execute(
		`UPDATE employee_salary_profile SET effective_from = ? WHERE id = ?`,
		[previousMonth, monthly.profileId]
	);
	await seedPayrollTimeEvidence(connection, {
		employeeId: monthly.id,
		userId: fixture.operator.userId,
		monthDate: previousMonth,
	});

	const time = await loadPayrollTime(
		monthly.id,
		previousMonth.slice(0, 7),
		connection as unknown as PayrollTimeExecutor
	);
	const fingerprint = payrollTimeFingerprint(
		time.days as unknown as Record<string, unknown>[],
		{
			month: previousMonth,
			employmentStart: previousMonth,
			employmentEnd: fixtureMonthEnd,
		}
	);
	const evidence = statutoryEvidenceOf({
		employment_state: GENERATION_STATUTORY_EVIDENCE.employment_state,
		employee_gender: GENERATION_STATUTORY_EVIDENCE.employee_gender,
		date_of_birth: GENERATION_STATUTORY_EVIDENCE.date_of_birth,
		eps_member: GENERATION_STATUTORY_EVIDENCE.eps_member,
		contribute_on_actual_pf_wage:
			GENERATION_STATUTORY_EVIDENCE.contribute_on_actual_pf_wage,
		is_person_with_disability:
			GENERATION_STATUTORY_EVIDENCE.is_person_with_disability,
		lwf_exempted: GENERATION_STATUTORY_EVIDENCE.lwf_exempted,
		pt_exempted: GENERATION_STATUTORY_EVIDENCE.pt_exempted,
	});
	const zeroStatutory = {
		pf_employee: 0,
		esic_employee: 0,
		pt: 0,
		mlwf: 0,
		retention: 0,
		lwf: 0,
		pf_employer: 0,
		esic_employer: 0,
		mlwf_employer: 0,
		insurance: 0,
		gratuity: 0,
		pf_admin: 0,
		edli: 0,
		lwf_employer: 0,
	};
	const snapshot = {
		version: 1,
		month: previousMonth,
		employee_id: monthly.id,
		pay_basis: 'monthly',
		salary_profile: {
			id: monthly.profileId,
			source: 'employee_salary_profile',
			effective_from: previousMonth,
			effective_to: fixtureMonthEnd,
		},
		pay_terms: {
			pay_basis: 'monthly',
			monthly_earnings: GENERATION_MONTHLY_EARNINGS,
			hourly_wage: null,
			overtime_rate: GENERATION_OVERTIME_RATE,
			legacy: false,
			complete: true,
			missing_fields: [],
			conflicting_fields: [],
		},
		employment: {
			start: previousMonth,
			end: fixtureMonthEnd,
			clip_start: previousMonth,
			clip_end: previousMonthEnd,
		},
		monthly_preview: null,
		overtime_preview: null,
		time_evidence: {
			fingerprint,
			days: time.days.map((day) => ({
				date: day.date,
				source: day.source,
				minutes: day.minutes,
				candidate_minutes: day.candidate_minutes,
				confirmation_state: day.confirmation_state,
				blocker_code: day.blocker?.code ?? null,
				input_fingerprint: day.input_fingerprint,
			})),
		},
		allowances: [],
		recoveries: [],
		statutory: zeroStatutory,
		statutory_evidence: {
			...evidence,
			fingerprint: statutoryEvidenceFingerprint(evidence),
			pf: null,
			esic: null,
			pt: null,
			lwf: null,
		},
		income_tax: {
			tds: 0,
			tds_percentage: 0,
			method: 'percentage',
			current_taxable_earnings: GENERATION_MONTHLY_EARNINGS,
			evidence_fingerprint: incomeTaxEvidenceFingerprint({
				month: previousMonth,
				profile: { tds_percentage: 0 },
				salaryType: 'monthly',
			}),
		},
		adjustments: [],
		earnings: {
			monthly_earnings_prorated: GENERATION_MONTHLY_EARNINGS,
			hourly_regular_amount: null,
			hourly_overtime_amount: null,
			hourly_total_amount: null,
			overtime_amount: 0,
			bonus: 0,
			incentive: 0,
			other_allowances: 0,
		},
		deductions: {
			pf_employee: 0,
			esic_employee: 0,
			pt: 0,
			mlwf: 0,
			retention: 0,
			lwf: 0,
			tds: 0,
			other_deductions: 0,
			loan_recovery: 0,
			advance_deduction: 0,
			total_deductions: 0,
		},
		employer_contributions: {
			pf_employer: 0,
			esic_employer: 0,
			mlwf_employer: 0,
			insurance: 0,
			gratuity: 0,
			pf_admin: 0,
			edli: 0,
			total_employer_contributions: 0,
		},
		totals: {
			gross: GENERATION_MONTHLY_EARNINGS,
			total_earnings: GENERATION_MONTHLY_EARNINGS,
			total_deductions: 0,
			net_pay: GENERATION_MONTHLY_EARNINGS,
			total_employer_contributions: 0,
			employer_cost: GENERATION_MONTHLY_EARNINGS,
			adjustment_amount: 0,
		},
	};
	const [result] = await connection.execute<ResultSetHeader>(
		`INSERT INTO payroll_slips (
        month, employee_id, gross, ctc_used, basic, hra, conveyance,
        call_allowance, total_earnings, total_deductions, net_pay,
        employer_cost, pf_employee, esic_employee, pt, mlwf, retention,
        lwf, tds, adjustment_amount, payment_status, salary_profile_id,
        salary_profile_source, salary_type, calculation_snapshot
      ) VALUES (?, ?, ?, 0, 0, 0, 0, 0, ?, 0, ?, ?, 0, 0, 0, 0, 0, 0, 0, 0,
                'paid', ?, 'employee_salary_profile', 'monthly', ?)`,
		[
			previousMonth,
			monthly.id,
			GENERATION_MONTHLY_EARNINGS,
			GENERATION_MONTHLY_EARNINGS,
			GENERATION_MONTHLY_EARNINGS,
			GENERATION_MONTHLY_EARNINGS,
			monthly.profileId,
			JSON.stringify(snapshot),
		]
	);
	return Number(result.insertId);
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
	// Random start per seed: a leaked run row from a previous attempt on
	// this worker then pushes the scan to a later free slot instead of
	// re-colliding on the same first slot every time.
	const start =
		Number.parseInt(sha256(`${namespace}:${randomUUID()}`).slice(0, 8), 16) %
		slots.length;
	const ordered = slots.slice(start).concat(slots.slice(0, start));
	for (const slot of ordered) {
		const monthDate = `${slot.year}-${String(slot.month).padStart(2, '0')}-01`;
		try {
			const [result] = await connection.execute<ResultSetHeader>(
				`INSERT INTO payroll_runs (
            month, year, run_number, status, total_employees, total_gross,
            total_deductions, total_net_pay, total_employer_contribution, remarks
          ) VALUES (?, ?, 1, 'draft', 0, 0, 0, 0, 0, ?)`,
				[
					slot.month,
					slot.year,
					`[payroll-generation ${namespace}] disposable fixture`,
				]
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
	const code = fitIdentifier(
		`${EMPLOYEE_CODE_PREFIX}-${key}-${codeSuffix}`,
		20
	);
	const name = `E2E510 ${lastName}`;
	const email =
		`${fitIdentifier(`${namespace}-${key}-${codeSuffix}`, 80).toLowerCase()}` +
		'@e2e.invalid';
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
	const [year, monthNumber] = input.monthDate
		.slice(0, 7)
		.split('-')
		.map(Number);
	const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	const monthEnd = `${input.monthDate.slice(0, 7)}-${String(lastDay).padStart(2, '0')}`;
	// Flag tail in column order: PF, ESIC, PT, MLWF, retention, insurance,
	// bonus and incentive explicitly not applicable, then TDS 0% and manual
	// override off. PF in particular must stay off: no Basic/DA earning
	// component is recorded on these profiles, so an applicable PF would
	// block generation at the PF wage-base guard. The #511 evidence tail
	// records the employment state and exemption/election decisions from
	// GENERATION_STATUTORY_EVIDENCE instead of leaving them NULL (missing).
	const [result] = await connection.execute<ResultSetHeader>(
		`INSERT INTO employee_salary_profile (
        employee_id, employer_cost, gross, gross_salary,
        std_hours_per_day, std_working_days, da_year,
        effective_from, effective_to, is_active, salary_type, pl_total,
        pay_basis, monthly_earnings, hourly_wage, overtime_rate,
        pf_applicable, esic_applicable, pt_applicable, mlwf_applicable,
        retention_applicable, insurance_applicable, bonus_applicable,
        incentive_applicable, tds_percentage, is_manual_override,
        employment_state, employee_gender, date_of_birth, eps_member,
        contribute_on_actual_pf_wage, is_person_with_disability,
        lwf_exempted, pt_exempted,
        cancelled_at, cancelled_by, cancelled_reason
      ) VALUES (?, ?, ?, ?, 8.0, 26, ?, ?, ?, 1, ?, 21, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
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
			GENERATION_STATUTORY_EVIDENCE.employment_state,
			GENERATION_STATUTORY_EVIDENCE.employee_gender,
			GENERATION_STATUTORY_EVIDENCE.date_of_birth,
			GENERATION_STATUTORY_EVIDENCE.eps_member,
			GENERATION_STATUTORY_EVIDENCE.contribute_on_actual_pf_wage,
			GENERATION_STATUTORY_EVIDENCE.is_person_with_disability,
			GENERATION_STATUTORY_EVIDENCE.lwf_exempted,
			GENERATION_STATUTORY_EVIDENCE.pt_exempted,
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
					'payroll_adjustments',
					'payroll_tax_openings',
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
