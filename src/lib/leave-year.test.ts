import { describe, expect, it } from 'vitest';
import {
	currentLeaveYear,
	formatLeaveYear,
	leaveYearOf,
	paidLeaveForYear,
} from './leave-year';

describe('Leave Year (April to March)', () => {
	it.each([
		['2026-03-31', 2025],
		['2026-04-01', 2026],
		['2026-12-31', 2026],
		['2027-01-01', 2026],
		['2027-03-31', 2026],
	])('puts %s in the year starting April %i', (date, year) => {
		expect(leaveYearOf(date)).toBe(year);
	});

	it('rolls over at midnight in India, not UTC', () => {
		expect(currentLeaveYear(Date.parse('2026-03-31T18:29:00Z'))).toBe(2025);
		expect(currentLeaveYear(Date.parse('2026-03-31T18:30:00Z'))).toBe(2026);
	});

	it('labels the year, including a century boundary', () => {
		expect(formatLeaveYear(2026)).toBe('2026-27');
		expect(formatLeaveYear(2099)).toBe('2099-00');
	});
});

describe('Paid Leave for a mid-year joiner', () => {
	it.each([
		['2026-04-15', 21],
		['2026-10-01', 10.5],
		['2026-09-30', 12.5],
		['2027-01-31', 5.5],
		['2027-03-31', 2],
		['2025-12-01', 21],
		['2027-04-01', 0],
	])('gives %s a total of %s days in 2026', (date, days) => {
		expect(paidLeaveForYear(21, date, 2026)).toBe(days);
	});

	it('gives the full total when the joining date is unknown', () => {
		expect(paidLeaveForYear(21, null, 2026)).toBe(21);
	});
});
