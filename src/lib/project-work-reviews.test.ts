import { describe, expect, it } from 'vitest';
import {
	evidenceCoversProject,
	mapProjectWorkReviewRow,
	nextProjectWorkReviewVersion,
	normalizeProjectWorkReviewAction,
	normalizeProjectWorkReviewMonth,
	normalizeProjectWorkReviewNote,
	normalizeReviewEmployeeId,
} from './project-work-reviews';
import type { TimesheetEvidenceSnapshot } from './timesheet-submission';

const evidence: TimesheetEvidenceSnapshot = {
	source: 'logged_activity_assignments.daily_entries',
	employee_id: 9,
	month: '2026-05',
	payable_hours: '8.5000',
	entries: [{ date: '2026-05-04', hours: 8.5 }],
	assignments: [
		{
			assignment_id: 'assignment-1',
			project_id: 17,
			project_code: 'PRJ-017',
			project_name: 'Riverside Works',
			activity_name: 'Structural design',
			discipline_name: null,
			entries: [{ date: '2026-05-04', hours: 8.5 }],
		},
	],
	read_at: '2026-06-01T04:00:00.000Z',
};

describe('project work review identity', () => {
	it('accepts a real YYYY-MM payroll month only', () => {
		expect(normalizeProjectWorkReviewMonth('2026-05')).toBe('2026-05');
		expect(normalizeProjectWorkReviewMonth(' 2026-05 ')).toBe('2026-05');
		expect(normalizeProjectWorkReviewMonth('2026-13')).toBeNull();
		expect(normalizeProjectWorkReviewMonth('05-2026')).toBeNull();
		expect(normalizeProjectWorkReviewMonth(null)).toBeNull();
	});

	it('accepts only the review and withdraw actions', () => {
		expect(normalizeProjectWorkReviewAction('review')).toBe('review');
		expect(normalizeProjectWorkReviewAction('withdraw')).toBe('withdraw');
		expect(normalizeProjectWorkReviewAction('delete')).toBeNull();
	});

	it('accepts a positive Employee id from a number or numeric string', () => {
		expect(normalizeReviewEmployeeId(9)).toBe(9);
		expect(normalizeReviewEmployeeId('9')).toBe(9);
		expect(normalizeReviewEmployeeId(0)).toBeNull();
		expect(normalizeReviewEmployeeId('nine')).toBeNull();
	});

	it('keeps a trimmed optional note and refuses one above the limit', () => {
		expect(normalizeProjectWorkReviewNote(undefined)).toEqual({
			ok: true,
			note: null,
		});
		expect(normalizeProjectWorkReviewNote('  Checked daily entries  ')).toEqual(
			{ ok: true, note: 'Checked daily entries' }
		);
		expect(
			normalizeProjectWorkReviewNote('x'.repeat(1001)).ok
		).toBe(false);
	});
});

describe('project work review versions', () => {
	it('starts at one and follows the highest recorded version', () => {
		expect(nextProjectWorkReviewVersion(null)).toBe(1);
		expect(nextProjectWorkReviewVersion(1)).toBe(2);
		expect(nextProjectWorkReviewVersion(4)).toBe(5);
	});
});

describe('project work review rows', () => {
	it('maps a stored version with its reviewer and project identity', () => {
		expect(
			mapProjectWorkReviewRow({
				id: 5,
				project_id: 17,
				employee_id: 9,
				month: '2026-05-01',
				version: 2,
				status: 'reviewed',
				note: 'Checked',
				reviewed_by: 3,
				reviewed_by_name: 'Lead User',
				reviewed_at: '2026-06-02 04:00:00',
				project_code: 'PRJ-017',
				project_name: 'Riverside Works',
			})
		).toEqual({
			id: 5,
			project_id: 17,
			employee_id: 9,
			month: '2026-05',
			version: 2,
			status: 'reviewed',
			note: 'Checked',
			reviewed_by: 3,
			reviewed_by_name: 'Lead User',
			reviewed_at: '2026-06-02 04:00:00',
			project_code: 'PRJ-017',
			project_name: 'Riverside Works',
		});
	});

	it('refuses a row with no reviewer time or an unknown status', () => {
		const row = {
			id: 5,
			project_id: 17,
			employee_id: 9,
			month: '2026-05-01',
			version: 1,
			status: 'reviewed',
			reviewed_by: 3,
			reviewed_at: '2026-06-02 04:00:00',
		};
		expect(mapProjectWorkReviewRow(row)).not.toBeNull();
		expect(
			mapProjectWorkReviewRow({ ...row, reviewed_at: null })
		).toBeNull();
		expect(
			mapProjectWorkReviewRow({ ...row, status: 'approved' })
		).toBeNull();
	});
});

describe('project scoping of recorded work', () => {
	it('covers the project by identity or code', () => {
		expect(
			evidenceCoversProject(evidence, {
				project_id: 17,
				project_code: 'OTHER',
			})
		).toBe(true);
		expect(
			evidenceCoversProject(evidence, {
				project_id: 17,
				project_code: null,
			})
		).toBe(true);
		expect(
			evidenceCoversProject(evidence, {
				project_id: 99,
				project_code: 'prj-017',
			})
		).toBe(true);
	});

	it("does not cover another Project's work", () => {
		expect(
			evidenceCoversProject(evidence, {
				project_id: 99,
				project_code: 'PRJ-099',
			})
		).toBe(false);
		expect(
			evidenceCoversProject(
				{ ...evidence, assignments: [] },
				{ project_id: 17, project_code: 'PRJ-017' }
			)
		).toBe(false);
	});
});
