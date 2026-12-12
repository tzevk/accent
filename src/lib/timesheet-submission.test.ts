import { describe, expect, it } from 'vitest';
import {
	analyzeDailyEntries,
	buildTimesheetEvidence,
	formatPayableHours,
	nextSubmissionVersion,
	normalizeSubmissionMonth,
	parseEvidenceSnapshot,
	roundPayableHours,
	submissionMonthDate,
	submissionMonthFromDate,
	toSubmissionSummary,
	type TimesheetEvidenceAssignment,
} from '@/lib/timesheet-submission';

/**
 * Expected values come from the recorded work a person reads in My Timesheet:
 * a full day is 8.5 hours, a half day 4.25, and an overnight Work Period split
 * at IST midnight gives each date its own share. No test recomputes them from
 * the implementation.
 */
describe('monthly Timesheet submission rules', () => {
	it('accepts only real YYYY-MM months and stores the first day', () => {
		expect(normalizeSubmissionMonth('2026-05')).toBe('2026-05');
		expect(normalizeSubmissionMonth('2026-13')).toBeNull();
		expect(normalizeSubmissionMonth('May 2026')).toBeNull();
		expect(submissionMonthDate('2026-05')).toBe('2026-05-01');
		expect(submissionMonthFromDate('2026-05-01')).toBe('2026-05');
		expect(submissionMonthFromDate('not-a-date')).toBeNull();
	});

	it('versions a resubmission from the highest recorded version', () => {
		expect(nextSubmissionVersion(null)).toBe(1);
		expect(nextSubmissionVersion(1)).toBe(2);
		expect(nextSubmissionVersion(7)).toBe(8);
		expect(nextSubmissionVersion(0)).toBe(1);
	});

	it('rounds Payable Hours once to four decimal places', () => {
		expect(roundPayableHours(8.5)).toBe(8.5);
		expect(roundPayableHours(0.33333)).toBe(0.3333);
		expect(roundPayableHours(-2)).toBe(0);
		expect(formatPayableHours(12.25)).toBe('12.2500');
		expect(formatPayableHours(0)).toBe('0.0000');
	});

	it('decodes historical duration entries without inventing endpoints', () => {
		const result = analyzeDailyEntries(
			JSON.stringify([
				{ date: '2026-05-04', hours: '8.5', remarks: 'Legacy' },
				{ date: '2026-05-05', hours: 4.25 },
			])
		);

		expect(result).toEqual({
			ok: true,
			entries: [
				{ date: '2026-05-04', hours: 8.5 },
				{ date: '2026-05-05', hours: 4.25 },
			],
		});
	});

	it('treats a missing or empty payload as a genuine empty read', () => {
		expect(analyzeDailyEntries(null)).toEqual({ ok: true, entries: [] });
		expect(analyzeDailyEntries('')).toEqual({ ok: true, entries: [] });
		expect(analyzeDailyEntries('[]')).toEqual({ ok: true, entries: [] });
		expect(analyzeDailyEntries('null')).toEqual({ ok: true, entries: [] });
	});

	it('blocks a payload that exists but cannot be read', () => {
		expect(analyzeDailyEntries('{not json')).toMatchObject({ ok: false });
		expect(analyzeDailyEntries('{"date":"2026-05-04"}')).toMatchObject({
			ok: false,
		});
		expect(
			analyzeDailyEntries([{ date: '2026-05-04', hours: 'many' }])
		).toMatchObject({ ok: false });
		expect(
			analyzeDailyEntries([{ date: '2026-05-04', hours: -1 }])
		).toMatchObject({ ok: false });
		expect(analyzeDailyEntries([{ hours: 8 }])).toMatchObject({ ok: false });
	});

	it('rejects a free-text payload that is not structured evidence', () => {
		const analysis = analyzeDailyEntries(
			'The timesheet saved a description, not entries'
		);
		expect(analysis.ok).toBe(false);
	});
});

describe('submission evidence snapshot', () => {
	const assignments: TimesheetEvidenceAssignment[] = [
		{
			assignment_id: 'assignment-b',
			project_id: 12,
			project_code: 'ACM-012',
			project_name: 'Client portal',
			activity_name: 'Development',
			discipline_name: 'Engineering',
			entries: [
				{ date: '2026-05-05', hours: 4.25 },
				{ date: '2026-05-04', hours: 8.5 },
			],
		},
		{
			assignment_id: 'assignment-a',
			project_id: 11,
			project_code: 'ACM-011',
			project_name: 'Internal tools',
			activity_name: 'Maintenance',
			discipline_name: null,
			entries: [{ date: '2026-05-04', hours: 2 }],
		},
		{
			assignment_id: 'empty-assignment',
			project_id: 13,
			project_code: 'ACM-013',
			project_name: 'No work in this month',
			activity_name: 'Support',
			discipline_name: null,
			entries: [],
		},
	];

	it('keeps each entry, the contributing assignments, and the exact total', () => {
		const snapshot = buildTimesheetEvidence({
			employeeId: 42,
			month: '2026-05',
			readAt: '2026-06-01T04:00:00.000Z',
			assignments,
		});

		expect(snapshot.source).toBe('logged_activity_assignments.daily_entries');
		expect(snapshot.employee_id).toBe(42);
		expect(snapshot.month).toBe('2026-05');
		// 8.5 + 4.25 + 2 recorded hours, rounded once.
		expect(snapshot.payable_hours).toBe('14.7500');
		expect(snapshot.entries).toEqual([
			{ date: '2026-05-04', hours: 2 },
			{ date: '2026-05-04', hours: 8.5 },
			{ date: '2026-05-05', hours: 4.25 },
		]);
		expect(snapshot.assignments.map((a) => a.assignment_id)).toEqual([
			'assignment-a',
			'assignment-b',
		]);
		expect(snapshot.read_at).toBe('2026-06-01T04:00:00.000Z');
	});

	it('records a genuine zero with no contributed evidence', () => {
		const snapshot = buildTimesheetEvidence({
			employeeId: 42,
			month: '2026-05',
			readAt: '2026-06-01T04:00:00.000Z',
			assignments: [assignments[2]],
		});

		expect(snapshot.payable_hours).toBe('0.0000');
		expect(snapshot.entries).toEqual([]);
		expect(snapshot.assignments).toEqual([]);
	});

	it('decodes a stored snapshot and rejects a foreign or corrupt one', () => {
		const snapshot = buildTimesheetEvidence({
			employeeId: 42,
			month: '2026-05',
			readAt: '2026-06-01T04:00:00.000Z',
			assignments,
		});

		expect(parseEvidenceSnapshot(JSON.stringify(snapshot))).toEqual(snapshot);
		expect(
			parseEvidenceSnapshot({ ...snapshot, source: 'attendance' })
		).toBeNull();
		expect(parseEvidenceSnapshot('{not json')).toBeNull();
	});

	it('projects a client-safe summary while preserving the stored hours', () => {
		const summary = toSubmissionSummary({
			id: 9,
			employee_id: 42,
			month: '2026-05',
			version: 2,
			status: 'submitted',
			payable_hours: '14.7500',
			evidence: null,
			submitted_by: 7,
			submitted_at: '2026-06-01 04:00:00',
			payroll_slip_id: null,
			payrolled_at: null,
		});

		expect(summary).toEqual({
			id: 9,
			month: '2026-05',
			version: 2,
			status: 'submitted',
			payable_hours: 14.75,
			submitted_at: '2026-06-01 04:00:00',
			submitted_by: 7,
			payroll_slip_id: null,
		});
	});
});
