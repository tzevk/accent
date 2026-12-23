import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	currentYear,
	financialYearLabel,
	formatHours,
	monthsForYear,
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
