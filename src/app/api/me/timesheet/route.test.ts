import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimesheetSubmissionRecord } from '@/lib/timesheet-submission';

const mocks = vi.hoisted(() => {
	const mockExecute = vi.fn();
	return {
		mockExecute,
		mockGetCurrentUser: vi.fn(),
		mockFetchTimesheetMeta: vi.fn(),
		mockFetchTimesheetData: vi.fn(),
		mockReadSubmittedTimesheet: vi.fn(),
		mockPreviewTimesheet: vi.fn(),
		mockSubmittedTimesheetMonths: vi.fn(),
		mockLoadLatestTimesheetSubmission: vi.fn(),
		mockSubmitTimesheet: vi.fn(),
	};
});

vi.mock('@/utils/database', () => ({
	withDb: vi.fn((fn) => fn({ execute: mocks.mockExecute })),
	query: vi.fn(),
	dbConnect: vi.fn(),
}));
vi.mock('@/utils/api-permissions', () => ({
	getCurrentUser: mocks.mockGetCurrentUser,
}));
// Handler boundaries, not app internals: what the response is built from.
vi.mock('@/app/reports/timesheet-report/data-source', () => ({
	fetchTimesheetMeta: mocks.mockFetchTimesheetMeta,
	fetchTimesheetData: mocks.mockFetchTimesheetData,
}));
vi.mock('@/server/timesheets/submissions', () => ({
	readSubmittedTimesheet: mocks.mockReadSubmittedTimesheet,
	previewTimesheet: mocks.mockPreviewTimesheet,
	submittedTimesheetMonths: mocks.mockSubmittedTimesheetMonths,
	submitTimesheet: mocks.mockSubmitTimesheet,
}));
vi.mock('@/server/timesheet-submission/store', () => ({
	loadLatestTimesheetSubmission: mocks.mockLoadLatestTimesheetSubmission,
}));

// Loaded after the mocks are registered: a static import would bind the real
// database, permission and data-source modules before the factories run.
const timesheetRoute = await import('@/app/api/me/timesheet/route');
const { GET, POST } = timesheetRoute;

const SESSION_USER = { id: 7, email: 'member@example.com' };
/** The Employee the session user is linked to — a different id on purpose. */
const LINKED_EMPLOYEE_ID = 42;

/** The current IST month (Asia/Kolkata), the route's own default. */
const CURRENT_MONTH = new Intl.DateTimeFormat('en-CA', {
	timeZone: 'Asia/Kolkata',
	year: 'numeric',
	month: '2-digit',
})
	.format(new Date())
	.slice(0, 7);

function get(search = '') {
	return GET(new Request(`http://localhost/api/me/timesheet${search}`));
}

function post(body: unknown) {
	return POST(
		new Request('http://localhost/api/me/timesheet', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})
	);
}

const submission = (
	version: number,
	payableHours: string
): TimesheetSubmissionRecord => ({
	id: 10 + version,
	employee_id: LINKED_EMPLOYEE_ID,
	month: '2026-05',
	version,
	status: 'submitted' as const,
	payable_hours: payableHours,
	evidence: null,
	submitted_by: SESSION_USER.id,
	submitted_at: `2026-06-0${version} 04:00:00`,
	payroll_slip_id: null,
	payrolled_at: null,
});

const summaryOf = (record: TimesheetSubmissionRecord) => ({
	id: record.id,
	month: record.month,
	version: record.version,
	status: record.status,
	payable_hours: Number(record.payable_hours),
	submitted_at: record.submitted_at,
	submitted_by: record.submitted_by,
	payroll_slip_id: record.payroll_slip_id,
});

const PREVIEW_REVISION = 'a'.repeat(64);

function mockPreviewReady(payableHours = '14.750000000') {
	mocks.mockPreviewTimesheet.mockResolvedValue({
		kind: 'ready',
		payable_hours: payableHours,
		revision: PREVIEW_REVISION,
	});
}

function canonicalSubmission(overrides: Record<string, unknown> = {}) {
	return {
		id: '1',
		payable_hours: '14.750000000',
		revision: PREVIEW_REVISION,
		submitted_at_ms: 1_700_000_000_000,
		...overrides,
	};
}

/** The link exists, so the identity resolves to LINKED_EMPLOYEE_ID. */
function mockLinkedEmployee(employeeId: number | null) {
	// db.execute resolves [rows, fields]; no row means no linked Employee.
	mocks.mockExecute.mockResolvedValue([
		employeeId === null ? [] : [{ employee_id: employeeId }],
		[],
	]);
}

describe('My Timesheet API — own month, own submitted version', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.mockGetCurrentUser.mockResolvedValue(SESSION_USER);
		mocks.mockFetchTimesheetMeta.mockResolvedValue({ months: ['2026-07'] });
		mocks.mockFetchTimesheetData.mockResolvedValue({
			employee: { id: LINKED_EMPLOYEE_ID, name: 'Member' },
		});
		mocks.mockSubmittedTimesheetMonths.mockResolvedValue([]);
		mocks.mockReadSubmittedTimesheet.mockResolvedValue({ kind: 'missing' });
		mocks.mockPreviewTimesheet.mockResolvedValue({ kind: 'unavailable' });
		mocks.mockLoadLatestTimesheetSubmission.mockResolvedValue(null);
	});

	it('ends an anonymous request with 401 and reads no Employee', async () => {
		mocks.mockGetCurrentUser.mockResolvedValue(null);

		const res = await get();

		expect(res.status).toBe(401);
		expect(mocks.mockExecute).not.toHaveBeenCalled();
	});

	it("takes the identity from the session user's linked Employee, never from the request", async () => {
		mockLinkedEmployee(LINKED_EMPLOYEE_ID);

		// A caller-supplied employee identifier, ignored rather than validated.
		const res = await get('?employee_id=999');

		expect(res.status).toBe(200);
		// The link was read for the session user, not for the requested id.
		expect(mocks.mockExecute).toHaveBeenCalledTimes(1);
		expect(mocks.mockExecute.mock.calls[0][1]).toEqual([SESSION_USER.id]);
		// The figures are the linked Employee's — no request shape can read
		// another Employee's Timesheet.
		expect(mocks.mockFetchTimesheetData).toHaveBeenCalledWith(
			LINKED_EMPLOYEE_ID,
			CURRENT_MONTH
		);
		expect(mocks.mockFetchTimesheetData).not.toHaveBeenCalledWith(
			999,
			expect.anything()
		);
		expect((await res.json()).meta.current_month).toBe(CURRENT_MONTH);
	});

	it('succeeds with no data when the account links to no Employee record', async () => {
		mockLinkedEmployee(null);

		const res = await get();
		const body = await res.json();

		expect(res.status).toBe(200);
		expect(body).toEqual({
			success: true,
			meta: { months: [CURRENT_MONTH], current_month: CURRENT_MONTH },
			data: null,
		});
		expect(mocks.mockFetchTimesheetData).not.toHaveBeenCalled();
	});

	it('falls back to the current month for a month outside the offered set', async () => {
		mockLinkedEmployee(LINKED_EMPLOYEE_ID);

		await get('?month=2099-12');

		expect(mocks.mockFetchTimesheetData).toHaveBeenCalledWith(
			LINKED_EMPLOYEE_ID,
			CURRENT_MONTH
		);
	});

	it('exposes an explicitly submitted zero separately from the live preview', async () => {
		mockLinkedEmployee(LINKED_EMPLOYEE_ID);
		const revision = 'b'.repeat(64);
		mocks.mockReadSubmittedTimesheet.mockResolvedValue({
			kind: 'submitted',
			submission: {
				id: '11111111-1111-4111-8111-111111111111',
				payable_hours: '0.000000000',
				revision,
				submitted_at_ms: 1_700_000_000_000,
			},
		});
		mocks.mockPreviewTimesheet.mockResolvedValue({
			kind: 'ready',
			payable_hours: '0.000000000',
			revision,
		});

		const body = await (await get()).json();

		expect(body.submission.kind).toBe('submitted');
		expect(body.submission.submission.payable_hours).toBe('0.000000000');
		expect(body.preview).toEqual({
			kind: 'ready',
			payable_hours: '0.000000000',
			revision,
		});
		expect(mocks.mockReadSubmittedTimesheet).toHaveBeenCalledWith({
			employeeId: LINKED_EMPLOYEE_ID,
			month: CURRENT_MONTH,
		});
	});

	it('honours a requested month the report offers', async () => {
		mockLinkedEmployee(LINKED_EMPLOYEE_ID);

		await get('?month=2026-07');

		expect(mocks.mockFetchTimesheetData).toHaveBeenCalledWith(
			LINKED_EMPLOYEE_ID,
			'2026-07'
		);
	});

	it('shows the current submitted version beside the month', async () => {
		mockLinkedEmployee(LINKED_EMPLOYEE_ID);
		const record = submission(2, '14.7500');
		mocks.mockLoadLatestTimesheetSubmission.mockResolvedValue(record);

		const res = await get();

		const body = await res.json();
		expect(res.status).toBe(200);
		expect(body.data.submission).toEqual(summaryOf(record));
		expect(mocks.mockLoadLatestTimesheetSubmission).toHaveBeenCalledWith(
			LINKED_EMPLOYEE_ID,
			CURRENT_MONTH
		);
	});

	it('401s a submission by an anonymous caller without reading an Employee', async () => {
		mocks.mockGetCurrentUser.mockResolvedValue(null);

		const res = await post({ month: '2026-05' });

		expect(res.status).toBe(401);
		expect(mocks.mockExecute).not.toHaveBeenCalled();
		expect(mocks.mockSubmitTimesheet).not.toHaveBeenCalled();
	});

	it('refuses another Employee’s identity instead of ignoring it', async () => {
		mockLinkedEmployee(LINKED_EMPLOYEE_ID);

		const res = await post({ month: '2026-05', employee_id: 999 });

		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({
			success: false,
			problem: 'employee_identity_forbidden',
		});
		expect(mocks.mockSubmitTimesheet).not.toHaveBeenCalled();
	});

	it('accepts a repeated request that names the caller’s own Employee', async () => {
		mockLinkedEmployee(LINKED_EMPLOYEE_ID);
		mockPreviewReady();
		mocks.mockSubmitTimesheet.mockResolvedValue({
			kind: 'submitted',
			submission: canonicalSubmission(),
			created: true,
		});

		const res = await post({
			month: '2026-05',
			employee_id: LINKED_EMPLOYEE_ID,
		});

		expect(res.status).toBe(201);
		expect(mocks.mockSubmitTimesheet).toHaveBeenCalledWith({
			employeeId: LINKED_EMPLOYEE_ID,
			month: '2026-05',
			actorId: SESSION_USER.id,
			revision: PREVIEW_REVISION,
		});
	});

	it('refuses a payroll-only reader who has no linked Employee', async () => {
		mockLinkedEmployee(null);

		const res = await post({ month: '2026-05' });

		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({
			success: false,
			problem: 'employee_not_linked',
		});
		expect(mocks.mockSubmitTimesheet).not.toHaveBeenCalled();
	});

	it('records the submitted hours and version returned by the store', async () => {
		mockLinkedEmployee(LINKED_EMPLOYEE_ID);
		mockPreviewReady();
		const recorded = canonicalSubmission({ id: '9' });
		mocks.mockSubmitTimesheet.mockResolvedValue({
			kind: 'submitted',
			submission: recorded,
			created: true,
		});

		const res = await post({ month: '2026-05' });

		expect(res.status).toBe(201);
		expect(await res.json()).toEqual({
			success: true,
			submission: recorded,
		});
		expect(mocks.mockFetchTimesheetData).not.toHaveBeenCalled();
	});

	it('persists a genuine zero as an explicit submitted zero', async () => {
		mockLinkedEmployee(LINKED_EMPLOYEE_ID);
		mockPreviewReady('0.000000000');
		mocks.mockSubmitTimesheet.mockResolvedValue({
			kind: 'submitted',
			submission: canonicalSubmission({ payable_hours: '0.000000000' }),
			created: true,
		});

		const res = await post({ month: '2026-05' });

		expect(res.status).toBe(201);
		const body = await res.json();
		expect(body.submission.payable_hours).toBe('0.000000000');
	});

	it('refuses a failed work read with its named problem', async () => {
		mockLinkedEmployee(LINKED_EMPLOYEE_ID);
		mocks.mockPreviewTimesheet.mockResolvedValue({ kind: 'unavailable' });

		const res = await post({ month: '2026-05' });

		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({
			success: false,
			problem: 'work_read_failed',
			error: 'Could not read the work records for this month.',
		});
		expect(mocks.mockSubmitTimesheet).not.toHaveBeenCalled();
	});

	it('treats a second submit as a new submitted version', async () => {
		mockLinkedEmployee(LINKED_EMPLOYEE_ID);
		mockPreviewReady();
		mocks.mockSubmitTimesheet
			.mockResolvedValueOnce({
				kind: 'submitted',
				submission: canonicalSubmission({ id: '1' }),
				created: true,
			})
			.mockResolvedValueOnce({
				kind: 'submitted',
				submission: canonicalSubmission({ id: '2' }),
				created: false,
			});

		const firstResponse = await post({ month: '2026-05' });
		const secondResponse = await post({ month: '2026-05' });

		expect((await firstResponse.json()).submission.id).toBe('1');
		expect((await secondResponse.json()).submission.id).toBe('2');
		expect(mocks.mockSubmitTimesheet).toHaveBeenCalledTimes(2);
	});

	it('rejects a month that is not a real calendar month', async () => {
		mockLinkedEmployee(LINKED_EMPLOYEE_ID);

		const res = await post({ month: '2026-13' });

		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			success: false,
			problem: 'month_invalid',
		});
		expect(mocks.mockSubmitTimesheet).not.toHaveBeenCalled();
	});
});

describe('POST /api/me/timesheet', () => {
	function post(data: unknown) {
		return timesheetRoute.POST(
			new Request('http://localhost/api/me/timesheet', {
				method: 'POST',
				body: JSON.stringify(data),
			})
		);
	}

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.mockGetCurrentUser.mockResolvedValue(SESSION_USER);
	});

	it('refuses an anonymous submission before looking up an Employee', async () => {
		mocks.mockGetCurrentUser.mockResolvedValue(null);

		expect((await post({ month: CURRENT_MONTH })).status).toBe(401);
		expect(mocks.mockExecute).not.toHaveBeenCalled();
	});

	it('rejects caller-supplied Employee and hours rather than trusting them', async () => {
		const response = await post({
			month: CURRENT_MONTH,
			revision: 'a'.repeat(64),
			employee_id: 999,
			payable_hours: 0,
		});

		expect(response.status).toBe(400);
		expect(mocks.mockExecute).not.toHaveBeenCalled();
	});

	it('records the previewed submission for the linked Employee only', async () => {
		mockLinkedEmployee(LINKED_EMPLOYEE_ID);
		const submission = {
			id: '11111111-1111-4111-8111-111111111111',
			payable_hours: '0.000000000',
			revision: 'a'.repeat(64),
			submitted_at_ms: 1_700_000_000_000,
		};
		mocks.mockSubmitTimesheet.mockResolvedValue({
			kind: 'submitted',
			submission,
			created: true,
		});

		const response = await post({
			month: CURRENT_MONTH,
			revision: submission.revision,
		});
		const body = await response.json();

		expect(response.status).toBe(201);
		expect(body.submission).toEqual(submission);
		expect(mocks.mockSubmitTimesheet).toHaveBeenCalledWith({
			month: CURRENT_MONTH,
			revision: submission.revision,
			employeeId: LINKED_EMPLOYEE_ID,
			actorId: SESSION_USER.id,
		});
	});

	it('answers 409 when the work records changed after the preview', async () => {
		mockLinkedEmployee(LINKED_EMPLOYEE_ID);
		mocks.mockSubmitTimesheet.mockResolvedValue({ kind: 'evidence_changed' });

		const response = await post({
			month: CURRENT_MONTH,
			revision: 'a'.repeat(64),
		});

		expect(response.status).toBe(409);
	});

	it('refuses a future month and an unlinked account before submitting', async () => {
		mockLinkedEmployee(LINKED_EMPLOYEE_ID);
		expect(
			(await post({ month: '2099-12', revision: 'a'.repeat(64) })).status
		).toBe(400);

		mockLinkedEmployee(null);
		expect(
			(await post({ month: CURRENT_MONTH, revision: 'a'.repeat(64) })).status
		).toBe(403);
		expect(mocks.mockSubmitTimesheet).not.toHaveBeenCalled();
	});
});
