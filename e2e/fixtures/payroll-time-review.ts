/**
 * Disposable fixture for the payroll time-review journey (#505).
 *
 * Seeds one active Employee with a far-future month of attendance and no
 * project time, so the Timesheet Report is in attendance-fallback mode:
 * every present working day is an unconfirmed fallback candidate, one
 * working day has no attendance row at all (missing time), and one day is
 * a half day. The month is far in the future so no seeded holiday or
 * parallel fixture can change its calendar. Three journey users cover the
 * permission matrix: reviewer (payroll update), reader (payroll read
 * only), and observer (reports read, no payroll access).
 */
import type { Connection, ResultSetHeader } from 'mysql2/promise';
import { fitIdentifier } from '../../scripts/e2e/contracts.ts';
import {
	createJourneyUser,
	type JourneyUser,
} from './journey-user.ts';

export const TIME_REVIEW_MONTH = '2046-02';

/**
 * Company weekly-off rule mirrored for fixture dates only (Sundays plus
 * 2nd/4th Saturdays; `src/utils/weekly-off.ts` is the production source).
 */
function isWeeklyOffFixture(date: string): boolean {
	const day = Number(date.slice(8, 10));
	const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
	if (weekday === 0) return true;
	if (weekday !== 6) return false;
	const saturdayOfMonth = Math.ceil(day / 7);
	return saturdayOfMonth === 2 || saturdayOfMonth === 4;
}

function workingDaysOf(month: string): string[] {
	const [year, monthNumber] = month.split('-').map(Number);
	const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	const days: string[] = [];
	for (let day = 1; day <= daysInMonth; day++) {
		const date = `${month}-${String(day).padStart(2, '0')}`;
		if (!isWeeklyOffFixture(date)) days.push(date);
	}
	return days;
}

function clockOf(minutes: number): string {
	return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
}

const WORKING_DAYS = workingDaysOf(TIME_REVIEW_MONTH);
const MISSING_DATE = WORKING_DAYS[7];
const HALF_DAY_DATE = WORKING_DAYS[8];
const MUTATED_DATE = WORKING_DAYS[1];
/** Fallback days: every working day except the missing one. */
const FALLBACK_DAY_COUNT = WORKING_DAYS.length - 1;
/** Present days at 480 + one half day at 240; the missing day confirms 0. */
const EXPECTED_PAYABLE_MINUTES = (WORKING_DAYS.length - 2) * 480 + 240;

export interface PayrollTimeReviewFixture {
	namespace: string;
	employee: { id: number; code: string; name: string };
	month: string;
	missingDate: string;
	/** A present day whose overtime input the journey changes mid-test. */
	mutatedDate: string;
	fallbackDayCount: number;
	/** Blockers before any confirmation: fallback days + the missing day. */
	initialBlockerCount: number;
	expectedPayableClock: string;
	reviewer: JourneyUser;
	reader: JourneyUser;
	observer: JourneyUser;
	dispose(): Promise<void>;
}

export async function seedPayrollTimeReviewFixture(
	db: Connection,
	namespace: string
): Promise<PayrollTimeReviewFixture> {
	const fixtureNamespace = namespace.trim();
	if (!fixtureNamespace) {
		throw new Error('[payroll-time-review] namespace must not be empty.');
	}

	const reviewer = await createJourneyUser(db, `${fixtureNamespace}-rev`, [
		'reports:read',
		'payroll:read',
		'payroll:update',
	]);
	const reader = await createJourneyUser(db, `${fixtureNamespace}-read`, [
		'reports:read',
		'payroll:read',
	]);
	const observer = await createJourneyUser(db, `${fixtureNamespace}-obs`, [
		'reports:read',
	]);

	// employees.employee_id is varchar(20); fitIdentifier hashes on overflow.
	const code = fitIdentifier(`${fixtureNamespace}-EMP`, 20);
	const firstName = 'Time';
	const lastName = `Review${fitIdentifier(fixtureNamespace, 20)}`;
	let employeeId = 0;
	try {
		const [result] = await db.execute<ResultSetHeader>(
			`INSERT INTO employees (
	        employee_id, first_name, last_name, email, department, position,
	        designation, status, employee_type, joining_date, isDelete
	      ) VALUES (?, ?, ?, ?, 'E2E Payroll Time', 'Reviewer',
	                'Reviewer', 'active', 'Permanent', '2024-01-01', 0)`,
			[
				code,
				firstName,
				lastName,
				`${fitIdentifier(fixtureNamespace, 60).toLowerCase()}@e2e.invalid`,
			]
		);
		employeeId = Number(result.insertId);
		if (!Number.isInteger(employeeId) || employeeId <= 0) {
			throw new Error('[payroll-time-review] employee was not inserted');
		}

		const rows: string[] = [];
		const params: Array<number | string> = [];
		for (const date of WORKING_DAYS) {
			if (date === MISSING_DATE) continue;
			const status = date === HALF_DAY_DATE ? 'HD' : 'P';
			rows.push('(?, ?, ?, 0, 0, 0)');
			params.push(employeeId, date, status);
		}
		await db.execute(
			`INSERT INTO employee_attendance (
	        employee_id, attendance_date, status, overtime_hours, is_weekly_off,
	        is_holiday
	      ) VALUES ${rows.join(', ')}`,
			params
		);
	} catch (error) {
		await disposeOwned(db, employeeId, [reviewer, reader, observer]).catch(
			() => undefined
		);
		throw error;
	}

	const fixture: PayrollTimeReviewFixture = {
		namespace: fixtureNamespace,
		employee: {
			id: employeeId,
			code,
			name: `${firstName} ${lastName}`,
		},
		month: TIME_REVIEW_MONTH,
		missingDate: MISSING_DATE,
		mutatedDate: MUTATED_DATE,
		fallbackDayCount: FALLBACK_DAY_COUNT,
		initialBlockerCount: FALLBACK_DAY_COUNT + 1,
		expectedPayableClock: clockOf(EXPECTED_PAYABLE_MINUTES),
		reviewer,
		reader,
		observer,
		dispose: () => disposeOwned(db, employeeId, [reviewer, reader, observer]),
	};
	return fixture;
}

async function disposeOwned(
	db: Connection,
	employeeId: number,
	users: JourneyUser[]
): Promise<void> {
	if (employeeId > 0) {
		await db.execute('DELETE FROM payroll_time_reviews WHERE employee_id = ?', [
			employeeId,
		]);
		await db.execute('DELETE FROM employee_attendance WHERE employee_id = ?', [
			employeeId,
		]);
		await db.execute('DELETE FROM employees WHERE id = ?', [employeeId]);
	}
	for (const user of users) {
		await user.dispose();
	}
}
