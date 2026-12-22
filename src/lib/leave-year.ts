/**
 * The Leave Year is the Indian financial year, 1 April to 31 March. It is
 * identified by the calendar year it starts in: 2026 means Apr 2026–Mar 2027.
 * `employee_leaves.year` stores this value.
 */
import { istDate } from '@/lib/work-periods';

/** The Leave Year that contains a `YYYY-MM-DD` date. */
export function leaveYearOf(date: string): number {
	const year = Number(date.slice(0, 4));
	return Number(date.slice(5, 7)) >= 4 ? year : year - 1;
}

/** The Leave Year for an instant, on the company (Asia/Kolkata) calendar. */
export function currentLeaveYear(nowMs: number = Date.now()): number {
	return leaveYearOf(istDate(nowMs));
}

/**
 * Paid Leave for one Employee's Leave Year. Someone who joins during the year
 * gets a twelfth of the yearly total for each month from the joining month to
 * March, rounded to the nearest half day. Years before joining give nothing.
 */
export function paidLeaveForYear(
	yearlyDays: number,
	joiningDate: string | null,
	year: number
): number {
	if (!joiningDate) return yearlyDays;
	const joinedYear = leaveYearOf(joiningDate);
	if (joinedYear < year) return yearlyDays;
	if (joinedYear > year) return 0;
	const month = Number(joiningDate.slice(5, 7));
	const monthsLeft = month >= 4 ? 16 - month : 4 - month;
	return Math.round((yearlyDays * monthsLeft * 2) / 12) / 2;
}

/** Display label, for example `2026-27`. */
export function formatLeaveYear(year: number): string {
	return `${year}-${String((year + 1) % 100).padStart(2, '0')}`;
}
