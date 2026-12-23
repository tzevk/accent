/**
 * Client-safe shapes and pure helpers for the Project-wise Manhours report.
 *
 * One report covers one Indian financial year, 1 April to 31 March, named by
 * the calendar year it starts in: 2026 means April 2026 through March 2027.
 * Values are Logged Hours and stay unrounded until display.
 */
import { istDate } from '@/lib/work-periods';

export const FINANCIAL_YEAR_MONTHS = 12;

/** Oldest financial year the page offers; the API rejects years outside it. */
export const EARLIEST_FINANCIAL_YEAR = 2000;

export interface ProjectRow {
	id: number;
	name: string;
	number: string;
	client: string;
	/** Twelve month values, April first, unrounded. */
	hours: number[];
	/** Annual total, unrounded. */
	total: number;
}

export interface Report {
	year: number;
	/** Twelve labels, for example `Apr 2026`. */
	months: string[];
	rows: ProjectRow[];
}

const MONTH_NAMES = [
	'Apr',
	'May',
	'Jun',
	'Jul',
	'Aug',
	'Sep',
	'Oct',
	'Nov',
	'Dec',
	'Jan',
	'Feb',
	'Mar',
] as const;

/** The twelve column labels for a financial year, April first. */
export function monthsForYear(year: number): string[] {
	return MONTH_NAMES.map(
		(name, index) => `${name} ${index < 9 ? year : year + 1}`
	);
}

/** Selector label, for example `2026–27`. */
export function financialYearLabel(year: number): string {
	return `${year}–${String((year + 1) % 100).padStart(2, '0')}`;
}

/**
 * The financial year containing now, on the company (Asia/Kolkata) calendar.
 * January to March still belong to the year that started the previous April.
 */
export function currentYear(): number {
	const today = istDate(Date.now());
	const year = Number(today.slice(0, 4));
	const month = Number(today.slice(5, 7));
	return month >= 4 ? year : year - 1;
}

/** Monthly and grand totals, summed before any rounding. */
export function totals(rows: ProjectRow[]): { hours: number[]; total: number } {
	const hours = Array.from({ length: FINANCIAL_YEAR_MONTHS }, () => 0);
	for (const row of rows) {
		for (let index = 0; index < FINANCIAL_YEAR_MONTHS; index += 1) {
			hours[index] += row.hours[index] ?? 0;
		}
	}
	return { hours, total: hours.reduce((sum, value) => sum + value, 0) };
}

const EMPTY_HOURS = '—';

/** Two decimals, or a dash when there are no hours. Never rounds the source. */
export function formatHours(value: number): string {
	if (!Number.isFinite(value) || value === 0) return EMPTY_HOURS;
	return value.toFixed(2);
}
