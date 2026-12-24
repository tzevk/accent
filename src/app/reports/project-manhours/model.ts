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

/** One month's unrounded value; missing or invalid entries count as zero. */
export function monthHours(row: ProjectRow, index: number): number {
	const value = row.hours[index];
	return Number.isFinite(value) ? value : 0;
}

/** The unrounded annual total, summed from the month values. */
export function rowTotal(row: ProjectRow): number {
	let total = 0;
	for (let index = 0; index < FINANCIAL_YEAR_MONTHS; index += 1) {
		total += monthHours(row, index);
	}
	return total;
}

/** Monthly and grand totals, summed before any rounding. */
export function totals(rows: readonly ProjectRow[]): {
	hours: number[];
	total: number;
} {
	const hours = Array.from({ length: FINANCIAL_YEAR_MONTHS }, () => 0);
	for (const row of rows) {
		for (let index = 0; index < FINANCIAL_YEAR_MONTHS; index += 1) {
			hours[index] += monthHours(row, index);
		}
	}
	return { hours, total: hours.reduce((sum, value) => sum + value, 0) };
}

/** A month index, April first, or the annual total column. */
export type SortKey = number | 'total';
export type SortDirection = 'asc' | 'desc';

export interface SortState {
	key: SortKey;
	direction: SortDirection;
}

export interface ViewOptions {
	/** Search across Project name, number and client. */
	search?: string;
	/** Reveal zero-hour Projects instead of hiding them. */
	showZeroHours?: boolean;
	sort?: SortState | null;
}

export interface ReportView {
	/** Visible Projects in display order. */
	rows: ProjectRow[];
	/** Unrounded monthly totals for those rows. */
	hours: number[];
	/** Unrounded grand total for those rows. */
	total: number;
	/** Projects matching the search before the zero-hour toggle. */
	matched: number;
	/** Zero-hour Projects the toggle hides from the matched set. */
	hiddenZeroHours: number;
}

/**
 * The visible Projects for one view of the matrix: search, zero-hour
 * selection and numeric sort. The Excel download reuses this so the workbook
 * keeps the screen's selection, order and totals.
 */
export function selectView(
	rows: readonly ProjectRow[],
	options: ViewOptions = {}
): ReportView {
	const query = (options.search ?? '').trim().toLowerCase();
	const searched = query
		? rows.filter((row) =>
				[row.name, row.number, row.client].some((value) =>
					value.toLowerCase().includes(query)
				)
			)
		: [...rows];
	const hidable = searched.filter((row) => rowTotal(row) === 0);
	const selected = options.showZeroHours
		? searched
		: searched.filter((row) => rowTotal(row) !== 0);
	const sort = options.sort;
	const ordered = sort
		? [...selected].sort((left, right) => {
				const difference =
					sort.key === 'total'
						? rowTotal(left) - rowTotal(right)
						: monthHours(left, sort.key) - monthHours(right, sort.key);
				return sort.direction === 'asc' ? difference : -difference;
			})
		: selected;
	const summary = totals(ordered);
	return {
		rows: ordered,
		hours: summary.hours,
		total: summary.total,
		matched: searched.length,
		hiddenZeroHours: options.showZeroHours ? 0 : hidable.length,
	};
}

/**
 * One view as query parameters. The page sends it to the Excel download and
 * `parseViewOptions` reads it back, so both sides share one encoding.
 */
export function viewSearchParams(
	year: number,
	options: ViewOptions
): URLSearchParams {
	const params = new URLSearchParams({ year: String(year) });
	const search = (options.search ?? '').trim();
	if (search) params.set('search', search);
	if (options.showZeroHours) params.set('zeroHours', '1');
	if (options.sort) {
		params.set('sort', String(options.sort.key));
		params.set('direction', options.sort.direction);
	}
	return params;
}

/** The view in a request, or null when any selection is malformed. */
export function parseViewOptions(params: URLSearchParams): ViewOptions | null {
	const zeroHours = params.get('zeroHours');
	if (zeroHours !== null && zeroHours !== '0' && zeroHours !== '1') return null;

	const key = params.get('sort');
	const direction = params.get('direction');
	let sort: SortState | null = null;
	if (key !== null || direction !== null) {
		if (key === null || !/^(?:total|\d|1[01])$/.test(key)) return null;
		if (direction !== 'asc' && direction !== 'desc') return null;
		sort = { key: key === 'total' ? 'total' : Number(key), direction };
	}

	return {
		search: params.get('search') ?? '',
		showZeroHours: zeroHours === '1',
		sort,
	};
}

const EMPTY_HOURS = '—';

/** Two decimals, or a dash when there are no hours. Never rounds the source. */
export function formatHours(value: number): string {
	if (!Number.isFinite(value) || value === 0) return EMPTY_HOURS;
	return value.toFixed(2);
}
