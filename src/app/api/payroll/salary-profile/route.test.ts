import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const mocks = vi.hoisted(() => ({
	mockEnsurePermission: vi.fn(),
	mockWithDb: vi.fn(),
	mockWithTransaction: vi.fn(),
	mockReadSalaryTimeline: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	withDb: mocks.mockWithDb,
	withTransaction: mocks.mockWithTransaction,
}));
vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: mocks.mockEnsurePermission,
	RESOURCES: { PAYROLL: 'payroll' },
	PERMISSIONS: {
		READ: 'read',
		CREATE: 'create',
		UPDATE: 'update',
		DELETE: 'delete',
	},
}));
vi.mock('@/lib/salary-profile-commands', () => ({
	readSalaryTimeline: mocks.mockReadSalaryTimeline,
}));

// Dynamic import after the hoisted mocks: the repository's payroll route tests
// use this to guarantee the route module sees its faked collaborators.
const { POST, GET } = await import('@/app/api/payroll/salary-profile/route');

const connection = { execute: vi.fn() };

const TIMELINE = {
	employee: { id: 11, employee_code: 'EMP011', full_name: 'Asha Rao' },
	server_date: '2026-11-15',
	as_of: '2026-11-15',
	month: '2026-11-01',
	timeline_version: 5,
	permissions: { can_read: true, can_update: false, can_delete: false },
	use: {
		used: true,
		ambiguous: false,
		unknown_history: false,
		months: ['2026-11-01'],
		ambiguous_months: [],
		agreements: [],
	},
	basis: {
		month: '2026-11-01',
		working_days: 22,
		std_hours_per_day: 8,
		basis_hours: 176,
		std_hours_source: 'agreement',
	},
	leave_usage: {
		as_of: '2026-11-15',
		year: 2026,
		month: '2026-11-01',
		pl_total: 21,
		used: 2,
		month_used: 0,
		balance: 19,
		months_recorded: 1,
		source: 'employee_attendance_summary',
	},
	agreements: [],
	current: {
		state: 'selected',
		agreement_source: 'employee_salary_profile',
		agreement_id: 71,
		agreement_ids: [],
	},
	legacy_current: {
		state: 'unavailable',
		agreement_source: null,
		agreement_id: null,
		agreement_ids: [],
	},
};

const signedInAs = (id = 9) =>
	mocks.mockEnsurePermission.mockImplementation(async () => ({
		authorized: true,
		user: { id },
	}));

const jsonRequest = (body: unknown) =>
	new Request('http://localhost/api/payroll/salary-profile', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

describe('salary-profile route — previous profiles are read-only (#501)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockWithDb.mockImplementation(async (fn: (db: unknown) => unknown) =>
			fn(connection)
		);
		mocks.mockWithTransaction.mockImplementation(
			async (fn: (db: unknown) => unknown) => fn(connection)
		);
		signedInAs();
		mocks.mockReadSalaryTimeline.mockResolvedValue({
			ok: true,
			timeline: TIMELINE,
		});
	});

	it('denies a caller without payroll:update', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			NextResponse.json(
				{ success: false, error: 'Forbidden: missing permission' },
				{ status: 403 }
			)
		);

		const response = await POST(
			jsonRequest({ operation: 'correct', employee_id: 11 })
		);

		expect(response.status).toBe(403);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('requires payroll:delete for cancellation', async () => {
		mocks.mockEnsurePermission.mockImplementation(
			async (_request: Request, _resource: string, permission: string) =>
				permission === 'delete'
					? NextResponse.json(
							{ success: false, error: 'Forbidden' },
							{ status: 403 }
						)
					: { authorized: true, user: { id: 9 } }
		);

		const response = await POST(
			jsonRequest({
				operation: 'cancel',
				employee_id: 11,
				agreement_id: 72,
				expected_timeline_version: 5,
			})
		);

		expect(response.status).toBe(403);
		expect(mocks.mockEnsurePermission).toHaveBeenCalledWith(
			expect.any(Request),
			'payroll',
			'delete'
		);
	});

	it('refuses every authorized legacy write and opens no transaction', async () => {
		const response = await POST(
			jsonRequest({
				operation: 'correct',
				employee_id: 11,
				agreement_id: 71,
				expected_timeline_version: 4,
				effective_from: '2026-11-01',
				employer_cost: 27500,
				std_hours_per_day: 8,
				performed_by: 999,
				actor_id: 444,
			})
		);

		expect(response.status).toBe(409);
		expect(mocks.mockEnsurePermission).toHaveBeenCalledWith(
			expect.any(Request),
			'payroll',
			'update'
		);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
		expect(mocks.mockReadSalaryTimeline).not.toHaveBeenCalled();
		await expect(response.json()).resolves.toEqual({
			success: false,
			error:
				'Previous Salary Profiles are read-only. Open Payroll Agreements to record terms.',
			code: 'legacy_salary_profile_read_only',
		});

		const cancel = await POST(
			jsonRequest({ operation: 'cancel', employee_id: 11, agreement_id: 71 })
		);
		expect(cancel.status).toBe(409);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('rejects an unknown operation and malformed JSON before authorization', async () => {
		const unknown = await POST(jsonRequest({ operation: 'delete' }));
		expect(unknown.status).toBe(400);

		const malformed = await POST(
			new Request('http://localhost/api/payroll/salary-profile', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{',
			})
		);
		expect(malformed.status).toBe(400);
		expect(mocks.mockEnsurePermission).not.toHaveBeenCalled();
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('refuses a write when the session has no performer identity', async () => {
		mocks.mockEnsurePermission.mockResolvedValue({
			authorized: true,
			user: null,
		});

		const response = await POST(
			jsonRequest({ operation: 'correct', employee_id: 11 })
		);

		expect(response.status).toBe(401);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});
});

describe('salary-profile route — payroll-authorized timeline read (issue #437)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockWithDb.mockImplementation(async (fn: (db: unknown) => unknown) =>
			fn(connection)
		);
		signedInAs();
		mocks.mockReadSalaryTimeline.mockResolvedValue({
			ok: true,
			timeline: TIMELINE,
		});
	});

	const getRequest = (query: string) =>
		new Request(`http://localhost/api/payroll/salary-profile?${query}`);

	it('returns the timeline read-only, whatever the caller could otherwise update', async () => {
		const response = await GET(
			getRequest('employee_id=11&date=2026-11-15&month=2026-11')
		);

		expect(response.status).toBe(200);
		expect(mocks.mockEnsurePermission).toHaveBeenCalledWith(
			expect.any(Request),
			'payroll',
			'read'
		);
		expect(mocks.mockReadSalaryTimeline).toHaveBeenCalledWith(connection, 11, {
			asOf: '2026-11-15',
			month: '2026-11',
			permissions: { update: false, delete: false },
		});
		await expect(response.json()).resolves.toEqual({
			success: true,
			data: TIMELINE,
		});
	});

	it('denies a payroll-only reader without payroll:read', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			NextResponse.json(
				{ success: false, error: 'Forbidden: missing permission' },
				{ status: 403 }
			)
		);

		const response = await GET(getRequest('employee_id=11'));

		expect(response.status).toBe(403);
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
	});

	it('rejects a missing or malformed employee id', async () => {
		const missing = await GET(getRequest(''));
		expect(missing.status).toBe(400);

		const malformed = await GET(getRequest('employee_id=abc'));
		expect(malformed.status).toBe(400);
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
	});

	it('maps a missing Employee to 404', async () => {
		mocks.mockReadSalaryTimeline.mockResolvedValue({
			ok: false,
			code: 'employee_not_found',
			status: 404,
			message: 'Employee 11 does not exist',
		});

		const response = await GET(getRequest('employee_id=11'));

		expect(response.status).toBe(404);
		await expect(response.json()).resolves.toEqual({
			success: false,
			error: 'Employee 11 does not exist',
			code: 'employee_not_found',
		});
	});
});
