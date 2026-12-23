import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	currentYear,
	financialYearLabel,
	formatHours,
	monthsForYear,
	rowTotal,
	selectView,
	totals,
	type ProjectRow,
} from './model';

function hours(values: Record<number, number> = {}): number[] {
	return Array.from({ length: 12 }, (_, index) => values[index] ?? 0);
}

function row(id: number, values: Record<number, number> = {}): ProjectRow {
	const rowHours = hours(values);
	return {
		id,
		name: `Project ${id}`,
		number: `PRJ-${id}`,
		client: `Client ${id}`,
		hours: rowHours,
		total: rowHours.reduce((sum, value) => sum + value, 0),
	};
}

describe('currentYear', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([
		// Asia/Kolkata is UTC+05:30, so the financial year turns over at
		// 18:30 UTC on 31 March.
		['2026-03-31T18:29:59.000Z', 2025],
		['2026-03-31T18:30:00.000Z', 2026],
		['2026-12-31T18:29:59.000Z', 2026],
		['2026-12-31T18:30:00.000Z', 2026],
		['2027-03-31T18:29:59.000Z', 2026],
		['2027-03-31T18:30:00.000Z', 2027],
	])('%s belongs to financial year %i', (instant, expected) => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(instant));
		expect(currentYear()).toBe(expected);
	});
});

describe('monthsForYear', () => {
	it('labels April through March with their calendar years', () => {
		expect(monthsForYear(2026)).toEqual([
			'Apr 2026',
			'May 2026',
			'Jun 2026',
			'Jul 2026',
			'Aug 2026',
			'Sep 2026',
			'Oct 2026',
			'Nov 2026',
			'Dec 2026',
			'Jan 2027',
			'Feb 2027',
			'Mar 2027',
		]);
	});
});

describe('financialYearLabel', () => {
	it('names the year by its start and end years', () => {
		expect(financialYearLabel(2026)).toBe('2026–27');
		expect(financialYearLabel(2099)).toBe('2099–00');
	});
});

describe('formatHours', () => {
	it('shows two decimals and a dash for no hours', () => {
		expect(formatHours(8.5)).toBe('8.50');
		expect(formatHours(12)).toBe('12.00');
		expect(formatHours(0)).toBe('—');
		expect(formatHours(Number.NaN)).toBe('—');
	});
});

describe('rowTotal', () => {
	it('adds the month values and treats missing entries as zero', () => {
		expect(rowTotal(row(1, { 0: 1.25, 5: 2.5 }))).toBeCloseTo(3.75, 12);
		expect(rowTotal({ ...row(2), hours: [1, Number.NaN] })).toBe(1);
		expect(rowTotal(row(3))).toBe(0);
	});
});

describe('selectView', () => {
	const rows = () => [row(1, { 0: 5 }), row(2), row(3, { 0: 2, 1: 1 })];

	it('hides zero-hour Projects by default and totals only visible rows', () => {
		const view = selectView(rows());

		expect(view.rows.map((entry) => entry.id)).toEqual([1, 3]);
		expect(view.hours[0]).toBe(7);
		expect(view.hours[1]).toBe(1);
		expect(view.total).toBe(8);
		expect(view.hiddenZeroHours).toBe(1);
	});

	it('reveals zero-hour Projects when the toggle is on', () => {
		const view = selectView(rows(), { showZeroHours: true });

		expect(view.rows.map((entry) => entry.id)).toEqual([1, 2, 3]);
		expect(view.hiddenZeroHours).toBe(0);
		expect(view.total).toBe(8);
	});

	it('searches Project name, number and client, ignoring case and space', () => {
		expect(
			selectView(rows(), { search: '  prj-3 ' }).rows.map((entry) => entry.id)
		).toEqual([3]);
		expect(
			selectView(rows(), { search: 'CLIENT 1' }).rows.map((entry) => entry.id)
		).toEqual([1]);
		expect(
			selectView(rows(), {
				search: 'project 2',
				showZeroHours: true,
			}).rows.map((entry) => entry.id)
		).toEqual([2]);
	});

	it('combines the search with the zero-hour toggle', () => {
		const values = [
			{ ...row(1, { 0: 4 }), name: 'Alpha worked' },
			{ ...row(2), name: 'Alpha zero' },
			{ ...row(3, { 0: 1 }), name: 'Beta worked' },
		];

		expect(
			selectView(values, { search: 'alpha' }).rows.map((entry) => entry.id)
		).toEqual([1]);
		expect(
			selectView(values, {
				search: 'alpha',
				showZeroHours: true,
			}).rows.map((entry) => entry.id)
		).toEqual([1, 2]);
	});

	it('sums the visible rows before rounding', () => {
		const view = selectView([row(1, { 0: 1.004 }), row(2, { 0: 1.004 })]);

		expect(view.hours[0]).toBeCloseTo(2.008, 12);
		expect(formatHours(view.hours[0])).toBe('2.01');
	});

	it('sorts a month numerically in both directions, with empty cells as zero', () => {
		const values = [row(1, { 0: 5 }), row(2, { 1: 1 }), row(3, { 0: 2 })];
		const ids = (direction: 'asc' | 'desc') =>
			selectView(values, { sort: { key: 0, direction } }).rows.map(
				(entry) => entry.id
			);

		expect(ids('asc')).toEqual([2, 3, 1]);
		expect(ids('desc')).toEqual([1, 3, 2]);
	});

	it('sorts the annual total without mutating the input order', () => {
		const values = [row(1, { 0: 1 }), row(2, { 0: 3 }), row(3, { 0: 2 })];
		const original = values.map((entry) => entry.id);

		const view = selectView(values, {
			sort: { key: 'total', direction: 'desc' },
		});

		expect(view.rows.map((entry) => entry.id)).toEqual([2, 3, 1]);
		expect(values.map((entry) => entry.id)).toEqual(original);
	});
});
describe('totals', () => {
	it('adds every month before rounding', () => {
		// Two rows of 1.004 each round to 1.00 per cell, but their unrounded
		// sum is 2.008 and must display as 2.01.
		const result = totals([
			row(1, { 0: 1.004, 1: 6.25 }),
			row(2, { 0: 1.004, 1: 2.25 }),
		]);

		expect(result.hours[0]).toBeCloseTo(2.008, 12);
		expect(formatHours(result.hours[0])).toBe('2.01');
		expect(result.hours[1]).toBeCloseTo(8.5, 12);
		expect(formatHours(result.hours[1])).toBe('8.50');
		expect(result.total).toBeCloseTo(10.508, 12);
		expect(formatHours(result.total)).toBe('10.51');
	});

	it('returns twelve zero months for no rows', () => {
		const result = totals([]);
		expect(result.hours).toEqual(Array(12).fill(0));
		expect(result.total).toBe(0);
	});
});
