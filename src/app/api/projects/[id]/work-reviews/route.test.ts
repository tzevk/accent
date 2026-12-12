import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectWorkReviewSummary } from '@/lib/project-work-reviews';
import type { TimesheetEvidenceSnapshot } from '@/lib/timesheet-submission';

const mocks = vi.hoisted(() => ({
	requireProjectAccess: vi.fn(),
	loadLeadPolicy: vi.fn(),
	readTimesheetWorkEvidence: vi.fn(),
	readProjectWorkReviewRoster: vi.fn(),
	recordProjectWorkReview: vi.fn(),
}));

vi.mock('@/lib/project-rights', () => ({
	requireProjectAccess: mocks.requireProjectAccess,
	loadLeadPolicy: mocks.loadLeadPolicy,
	projectAccessDeniedResponse: () =>
		Response.json(
			{ success: false, error: 'You do not have permission to access this project' },
			{ status: 403 }
		),
}));
vi.mock('@/server/timesheet-submission/store', () => ({
	readTimesheetWorkEvidence: mocks.readTimesheetWorkEvidence,
}));
vi.mock('@/server/project-work-reviews/store', () => ({
	readProjectWorkReviewRoster: mocks.readProjectWorkReviewRoster,
	recordProjectWorkReview: mocks.recordProjectWorkReview,
}));

// A static import would bind the real project, work-evidence, and store
// modules before the mock factories run; the route must load after them.
const { GET, POST } = await import(
	'@/app/api/projects/[id]/work-reviews/route'
);

const SESSION_USER = { id: 3, email: 'lead@example.com', full_name: 'Lead User' };
const PROJECT = {
	project_id: 17,
	project_code: 'PRJ-017',
	project_team: JSON.stringify([{ user_id: 3, role: 'Project Lead' }]),
};

const review: ProjectWorkReviewSummary = {
	id: 21,
	project_id: 17,
	employee_id: 9,
	month: '2026-05',
	version: 1,
	status: 'reviewed',
	note: 'Checked daily entries',
	reviewed_by: 3,
	reviewed_by_name: 'Lead User',
	reviewed_at: '2026-06-02 04:00:00',
	project_code: 'PRJ-017',
	project_name: 'Riverside Works',
};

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

function access(options: { isLead?: boolean; edit?: boolean } = {}) {
	return {
		user: SESSION_USER,
		project: PROJECT,
		rights: {
			isLead: options.isLead ?? true,
			sections: { project_activity: { edit: options.edit ?? true } },
		},
		leadPolicy: { sections: {} },
		db: { release: vi.fn() },
		ownsDb: false,
	};
}

function request(method: string, body?: unknown, search = '') {
	return new Request(
		`http://localhost/api/projects/17/work-reviews${search}`,
		{
			method,
			headers:
				body === undefined
					? undefined
					: { 'Content-Type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
		}
	);
}

function params() {
	return { params: Promise.resolve({ id: '17' }) };
}

async function get(search = '?month=2026-05') {
	return GET(request('GET', undefined, search) as never, params());
}

async function post(body: unknown) {
	return POST(request('POST', body) as never, params());
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-06-01T04:00:00.000Z'));
	vi.clearAllMocks();
	mocks.requireProjectAccess.mockResolvedValue(access());
	mocks.readTimesheetWorkEvidence.mockResolvedValue({ ok: true, evidence });
	mocks.readProjectWorkReviewRoster.mockResolvedValue([
		{
			employee_id: 9,
			employee_code: 'E009',
			name: 'Asha Rao',
			hours: 8.5,
			review,
		},
	]);
	mocks.recordProjectWorkReview.mockResolvedValue({ ok: true, review });
});

afterEach(() => {
	vi.useRealTimers();
});

describe('Project Lead review scope', () => {
	it('refuses a Project Lead whose shared policy makes Project Activity read-only', async () => {
		mocks.requireProjectAccess.mockResolvedValue(access({ edit: false }));

		const res = await post({
			employee_id: 9,
			month: '2026-05',
			action: 'review',
		});

		expect(res.status).toBe(403);
		expect(mocks.recordProjectWorkReview).not.toHaveBeenCalled();
	});

	it('refuses a member with Project Activity edit but no Project Lead role', async () => {
		mocks.requireProjectAccess.mockResolvedValue(access({ isLead: false }));

		const res = await get();

		expect(res.status).toBe(403);
		expect(mocks.readProjectWorkReviewRoster).not.toHaveBeenCalled();
	});

	it('refuses a Project the caller cannot open before reading reviews', async () => {
		mocks.requireProjectAccess.mockResolvedValue({
			response: Response.json({ success: false }, { status: 403 }),
		});

		const res = await get();

		expect(res.status).toBe(403);
		expect(mocks.readProjectWorkReviewRoster).not.toHaveBeenCalled();
	});
});

describe('Project Lead review of one Project, Employee, and month', () => {
	it('lists the month’s recorded Project work with its current review state', async () => {
		const res = await get();

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.month).toBe('2026-05');
		expect(body.data.employees).toEqual([
			{
				employee_id: 9,
				employee_code: 'E009',
				name: 'Asha Rao',
				hours: 8.5,
				review,
			},
		]);
		expect(mocks.readProjectWorkReviewRoster).toHaveBeenCalledWith(
			expect.anything(),
			17,
			'2026-05'
		);
	});

	it('records the reviewer from the session and the review time', async () => {
		const res = await post({
			employee_id: 9,
			month: '2026-05',
			action: 'review',
			note: 'Checked daily entries',
		});

		expect(res.status).toBe(200);
		expect(mocks.recordProjectWorkReview).toHaveBeenCalledWith({
			projectId: 17,
			employeeId: 9,
			userId: 3,
			month: '2026-05',
			action: 'review',
			note: 'Checked daily entries',
			now: new Date('2026-06-01T04:00:00.000Z'),
		});
		expect((await res.json()).data.review).toEqual(review);
	});

	it('withdraws the current review without deleting its history', async () => {
		const withdrawn = { ...review, version: 2, status: 'withdrawn' as const };
		mocks.recordProjectWorkReview.mockResolvedValue({
			ok: true,
			review: withdrawn,
		});

		const res = await post({
			employee_id: 9,
			month: '2026-05',
			action: 'withdraw',
		});

		expect(res.status).toBe(200);
		expect(mocks.recordProjectWorkReview).toHaveBeenCalledWith(
			expect.objectContaining({ action: 'withdraw', note: null })
		);
		expect((await res.json()).data.review).toEqual(withdrawn);
	});

	it("refuses another Project's work for the same Employee and month", async () => {
		mocks.readTimesheetWorkEvidence.mockResolvedValue({
			ok: true,
			evidence: {
				...evidence,
				assignments: [
					{
						...evidence.assignments[0],
						project_id: 99,
						project_code: 'PRJ-099',
					},
				],
			},
		});

		const res = await post({
			employee_id: 9,
			month: '2026-05',
			action: 'review',
		});

		expect(res.status).toBe(422);
		const body = await res.json();
		expect(body.code).toBe('PROJECT_WORK_NOT_FOUND');
		expect(mocks.recordProjectWorkReview).not.toHaveBeenCalled();
	});

	it('lets a Lead withdraw a review even when the recorded work is no longer present', async () => {
		mocks.readTimesheetWorkEvidence.mockResolvedValue({
			ok: true,
			evidence: { ...evidence, assignments: [] },
		});
		mocks.recordProjectWorkReview.mockResolvedValue({
			ok: true,
			review: { ...review, version: 2, status: 'withdrawn' },
		});

		const res = await post({
			employee_id: 9,
			month: '2026-05',
			action: 'withdraw',
		});

		expect(res.status).toBe(200);
		expect(mocks.recordProjectWorkReview).toHaveBeenCalledWith(
			expect.objectContaining({ action: 'withdraw' })
		);
	});

	it('refuses to withdraw when no current review exists', async () => {
		mocks.recordProjectWorkReview.mockResolvedValue({
			ok: false,
			problem: 'review_not_found',
			detail: 'There is no current review to withdraw.',
		});

		const res = await post({
			employee_id: 9,
			month: '2026-05',
			action: 'withdraw',
		});

		expect(res.status).toBe(409);
		expect((await res.json()).code).toBe('PROJECT_WORK_REVIEW_NOT_FOUND');
	});

	it('refuses a malformed month before reading work', async () => {
		const res = await post({
			employee_id: 9,
			month: '2026-13',
			action: 'review',
		});

		expect(res.status).toBe(400);
		expect(mocks.readTimesheetWorkEvidence).not.toHaveBeenCalled();
	});
});
