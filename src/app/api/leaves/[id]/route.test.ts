import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mocks must be registered before the route module loads, so the route is
// imported dynamically (static imports would bind the unmocked modules).
const mockDrizzleExecute = vi.fn();
const mockRelease = vi.fn();
const mockConn = { execute: vi.fn(), release: mockRelease };

vi.mock('@/utils/database', () => ({
	dbConnect: vi.fn(async () => mockConn),
	withTransaction: vi.fn(async (fn: (db: unknown) => Promise<unknown>) =>
		fn(mockConn)
	),
}));

vi.mock('drizzle-orm/mysql2', () => ({
	drizzle: vi.fn(() => ({ execute: mockDrizzleExecute })),
}));

const mockEnsurePermission = vi.fn();
const mockGetCurrentUser = vi.fn();
vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: (...args: unknown[]) => mockEnsurePermission(...args),
	getCurrentUser: (...args: unknown[]) => mockGetCurrentUser(...args),
	RESOURCES: { LEAVES: 'leaves' },
	PERMISSIONS: {
		READ: 'read',
		CREATE: 'create',
		UPDATE: 'update',
		DELETE: 'delete',
		APPROVE: 'approve',
	},
}));

const mockCheckPermission = vi.fn();
vi.mock('@/utils/permissions', () => ({
	checkPermission: (...args: unknown[]) => mockCheckPermission(...args),
}));

vi.mock('@/utils/activity-logger', () => ({
	logActivity: vi.fn(async () => {}),
}));

const mockLockEmployee = vi.fn(async () => {});
const mockEnsureOverlap = vi.fn(async () => {});
const mockHolidays = vi.fn(async () => new Set<string>());
const mockApply = vi.fn();
const mockRevert = vi.fn(async () => [] as string[]);

vi.mock('@/utils/leave-helpers', async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		getActiveHolidaysInRange: (...args: unknown[]) => mockHolidays(...args),
		lockLeaveEmployee: (...args: unknown[]) => mockLockEmployee(...args),
		ensureNoLeaveOverlap: (...args: unknown[]) => mockEnsureOverlap(...args),
		applyApprovedLeave: (...args: unknown[]) => mockApply(...args),
		revertApprovedLeave: (...args: unknown[]) => mockRevert(...args),
	};
});

const mockRefresh = vi.fn(async () => {});
vi.mock('@/server/leaves/attendance-summary', () => ({
	refreshAttendanceSummaries: (...args: unknown[]) => mockRefresh(...args),
}));

const mockReconcile = vi.fn(async () => ({
	converted: [],
	reversed: [],
	touchedDates: [] as string[],
}));
vi.mock('@/server/leaves/manual-sandwich', () => ({
	reconcileAttendanceSandwich: (...args: unknown[]) => mockReconcile(...args),
}));

const { PATCH, DELETE } = await import('@/app/api/leaves/[id]/route');

type Row = Record<string, unknown>;

function resultRows(rows: Row[]) {
	return [rows, []] as const;
}

function resultUpdate(affectedRows = 1) {
	return [{ affectedRows }, []] as const;
}

function patchRequest(body: unknown): Request {
	return new Request('http://localhost/api/leaves/5', {
		method: 'PATCH',
		headers: { 'content-type': 'application/json' },
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});
}

function deleteRequest(query = ''): Request {
	return new Request(`http://localhost/api/leaves/5${query}`, {
		method: 'DELETE',
	});
}

const reviewer = { id: 9, full_name: 'Ravi', is_super_admin: true };

function appRow(overrides: Row = {}): Row {
	return {
		id: 5,
		user_id: 3,
		employee_id: 12,
		leave_type_id: 2,
		start_date: '2026-10-09',
		end_date: '2026-10-12',
		half_day: 0,
		duration_days: '2.0',
		status: 'pending',
		reviewed_by: null,
		reviewed_at: null,
		review_notes: null,
		written_attendance: null,
		sandwich_acknowledged_dates: null,
		...overrides,
	};
}

const typeRow = {
	code: 'CL',
	is_paid: 1,
	requires_balance: 1,
	default_annual_quota: '12.0',
};

const auditRow = {
	version: 3,
	attendance: [
		{ date: '2026-10-09', prev_status: null },
		{ date: '2026-10-10', prev_status: 'WO' },
		{ date: '2026-10-11', prev_status: 'WO' },
		{ date: '2026-10-12', prev_status: null },
	],
	balances: [{ leave_type_id: 2, year: 2026, days: 2 }],
	applied_paid_days: 2,
	applied_unpaid_days: 2,
	affected_dates: ['2026-10-09', '2026-10-10', '2026-10-11', '2026-10-12'],
};

function queueSnapshot(app: Row, updateRows = 1) {
	mockDrizzleExecute
		.mockResolvedValueOnce(
			resultRows([
				{
					user_id: Number(app.user_id),
					employee_id: app.employee_id,
					status: app.status,
				},
			])
		)
		.mockResolvedValueOnce(resultRows([app]))
		.mockResolvedValueOnce(resultRows([typeRow]))
		.mockResolvedValueOnce(resultUpdate(updateRows));
}

beforeEach(() => {
	vi.clearAllMocks();
	mockDrizzleExecute.mockReset();
	mockEnsurePermission.mockReset();
	mockGetCurrentUser.mockReset();
	mockCheckPermission.mockReset();
	mockLockEmployee.mockReset();
	mockEnsureOverlap.mockReset();
	mockHolidays.mockReset();
	mockApply.mockReset();
	mockRevert.mockReset();
	mockRefresh.mockReset();
	mockReconcile.mockReset();
	mockEnsurePermission.mockResolvedValue({ authorized: true, user: reviewer });
	mockGetCurrentUser.mockResolvedValue({ id: 3, is_super_admin: false });
	mockCheckPermission.mockReturnValue(false);
	mockHolidays.mockResolvedValue(new Set<string>());
	mockLockEmployee.mockResolvedValue(undefined);
	mockEnsureOverlap.mockResolvedValue(undefined);
	mockRevert.mockResolvedValue([
		'2026-10-09',
		'2026-10-10',
		'2026-10-11',
		'2026-10-12',
	]);
	mockApply.mockResolvedValue(auditRow);
	mockReconcile.mockResolvedValue({
		converted: [],
		reversed: [],
		touchedDates: [],
	});
});

describe('PATCH /api/leaves/[id]', () => {
	it('requires expected_status before reading the application', async () => {
		const response = await PATCH(patchRequest({ status: 'approved' }), {
			params: Promise.resolve({ id: '5' }),
		});
		expect(response.status).toBe(400);
		const payload = await response.json();
		expect(payload.code).toBe('expected_status_required');
		expect(mockDrizzleExecute).not.toHaveBeenCalled();
	});

	it('approves under the employee mutex using the exact confirmed dates', async () => {
		const app = appRow();
		queueSnapshot(app);

		const response = await PATCH(
			patchRequest({
				status: 'approved',
				expected_status: 'pending',
				sandwich_acknowledged_dates: ['2026-10-10', '2026-10-11'],
			}),
			{ params: Promise.resolve({ id: '5' }) }
		);
		expect(response.status).toBe(200);
		const payload = await response.json();
		expect(payload.data).toMatchObject({
			id: 5,
			status: 'approved',
			employee_id: 12,
			duration_days: 2,
			sandwich_days_count: 2,
			applied_paid_days: 2,
			applied_unpaid_days: 2,
		});

		expect(mockLockEmployee).toHaveBeenCalledWith(mockConn, 12);
		expect(mockApply).toHaveBeenCalledWith(
			mockConn,
			expect.anything(),
			9,
			new Set()
		);
		expect(mockReconcile).toHaveBeenCalledWith(
			expect.anything(),
			12,
			expect.arrayContaining(['2026-10-10', '2026-10-11']),
			{ existingOnly: true }
		);
		expect(mockRefresh).toHaveBeenCalledWith(
			expect.anything(),
			12,
			expect.arrayContaining(['2026-10-10', '2026-10-11'])
		);
	});

	it('accepts persisted submission dates when the reviewer omits a repeat acknowledgement', async () => {
		const app = appRow({
			sandwich_acknowledged_dates: '["2026-10-10","2026-10-11"]',
		});
		queueSnapshot(app);

		const response = await PATCH(
			patchRequest({ status: 'approved', expected_status: 'pending' }),
			{ params: Promise.resolve({ id: '5' }) }
		);
		expect(response.status).toBe(200);
		expect(mockApply).toHaveBeenCalled();
	});

	it('returns 409 for stale expected_status without side effects', async () => {
		const app = appRow({ status: 'approved' });
		mockDrizzleExecute
			.mockResolvedValueOnce(resultRows([{ employee_id: 12 }]))
			.mockResolvedValueOnce(resultRows([app]))
			.mockResolvedValueOnce(resultRows([typeRow]));

		const response = await PATCH(
			patchRequest({ status: 'approved', expected_status: 'pending' }),
			{ params: Promise.resolve({ id: '5' }) }
		);
		expect(response.status).toBe(409);
		const payload = await response.json();
		expect(payload.code).toBe('stale_status');
		expect(mockRevert).not.toHaveBeenCalled();
		expect(mockApply).not.toHaveBeenCalled();
		expect(mockRefresh).not.toHaveBeenCalled();
		expect(mockReconcile).not.toHaveBeenCalled();
	});

	it('requires a current review acknowledgement when legacy pending dates are missing extras', async () => {
		const app = appRow();
		mockDrizzleExecute
			.mockResolvedValueOnce(resultRows([{ employee_id: 12 }]))
			.mockResolvedValueOnce(resultRows([app]))
			.mockResolvedValueOnce(resultRows([typeRow]));

		const response = await PATCH(
			patchRequest({ status: 'approved', expected_status: 'pending' }),
			{ params: Promise.resolve({ id: '5' }) }
		);
		expect(response.status).toBe(409);
		const payload = await response.json();
		expect(payload.code).toBe('sandwich_acknowledgment_required');
		expect(payload.data.sandwich_dates).toEqual(['2026-10-10', '2026-10-11']);
		expect(mockApply).not.toHaveBeenCalled();
		expect(mockRevert).not.toHaveBeenCalled();
	});

	it('rejects approval of a legacy application without a durable Employee link', async () => {
		const app = appRow({ employee_id: null });
		mockDrizzleExecute
			.mockResolvedValueOnce(resultRows([{ employee_id: null }]))
			.mockResolvedValueOnce(resultRows([app]))
			.mockResolvedValueOnce(resultRows([typeRow]));

		const response = await PATCH(
			patchRequest({
				status: 'approved',
				expected_status: 'pending',
				sandwich_acknowledged_dates: ['2026-10-10', '2026-10-11'],
			}),
			{ params: Promise.resolve({ id: '5' }) }
		);
		expect(response.status).toBe(409);
		const payload = await response.json();
		expect(payload.code).toBe('employee_link_required');
		expect(mockLockEmployee).not.toHaveBeenCalled();
		expect(mockApply).not.toHaveBeenCalled();
	});

	it('reverses an approved application and clears applied totals on reopen', async () => {
		const app = appRow({
			status: 'approved',
			written_attendance: JSON.stringify(auditRow),
			sandwich_acknowledged_dates: '["2026-10-10","2026-10-11"]',
			applied_paid_days: '2.0',
			applied_unpaid_days: '2.0',
		});
		queueSnapshot(app);

		const response = await PATCH(
			patchRequest({ status: 'pending', expected_status: 'approved' }),
			{ params: Promise.resolve({ id: '5' }) }
		);
		expect(response.status).toBe(200);
		const payload = await response.json();
		expect(payload.data.applied_paid_days).toBeNull();
		expect(payload.data.applied_unpaid_days).toBeNull();
		expect(mockRevert).toHaveBeenCalledWith(mockConn, expect.anything());
		expect(mockApply).not.toHaveBeenCalled();
		expect(mockRefresh).toHaveBeenCalledWith(
			expect.anything(),
			12,
			expect.arrayContaining(['2026-10-09'])
		);
	});

	it('rejects legacy reversal because the stored Employee identity is missing', async () => {
		const app = appRow({
			employee_id: null,
			status: 'approved',
			written_attendance: JSON.stringify(auditRow),
		});
		mockDrizzleExecute
			.mockResolvedValueOnce(resultRows([{ employee_id: null }]))
			.mockResolvedValueOnce(resultRows([app]))
			.mockResolvedValueOnce(resultRows([typeRow]));

		const response = await PATCH(
			patchRequest({
				status: 'rejected',
				expected_status: 'approved',
				review_notes: 'No longer needed',
			}),
			{ params: Promise.resolve({ id: '5' }) }
		);
		expect(response.status).toBe(409);
		const payload = await response.json();
		expect(payload.code).toBe('employee_link_required');
		expect(mockRevert).not.toHaveBeenCalled();
	});

	it('fails the deletion-side state guard with 409 instead of overwriting a concurrent review', async () => {
		const app = appRow();
		queueSnapshot(app, 0);

		const response = await PATCH(
			patchRequest({
				status: 'approved',
				expected_status: 'pending',
				sandwich_acknowledged_dates: ['2026-10-10', '2026-10-11'],
			}),
			{ params: Promise.resolve({ id: '5' }) }
		);
		expect(response.status).toBe(409);
		const payload = await response.json();
		expect(payload.code).toBe('stale_status');
	});

	it('passes through a 403 authorization response without a transaction', async () => {
		mockEnsurePermission.mockResolvedValue(
			new Response(JSON.stringify({ success: false }), { status: 403 })
		);

		const response = await PATCH(
			patchRequest({ status: 'approved', expected_status: 'pending' }),
			{ params: Promise.resolve({ id: '5' }) }
		);
		expect(response.status).toBe(403);
		expect(mockDrizzleExecute).not.toHaveBeenCalled();
	});
});

describe('DELETE /api/leaves/[id]', () => {
	it('returns 401 without a session', async () => {
		mockGetCurrentUser.mockResolvedValue(null);
		const response = await DELETE(deleteRequest(), {
			params: Promise.resolve({ id: '5' }),
		});
		expect(response.status).toBe(401);
	});

	it('lets the owner withdraw a pending application', async () => {
		const app = appRow();
		queueSnapshot(app);

		const response = await DELETE(deleteRequest(), {
			params: Promise.resolve({ id: '5' }),
		});
		expect(response.status).toBe(200);
		expect(mockLockEmployee).toHaveBeenCalledWith(mockConn, 12);
	});

	it('refuses an owner withdrawal once the request is no longer pending', async () => {
		queueSnapshot(appRow({ status: 'approved' }));

		const response = await DELETE(deleteRequest(), {
			params: Promise.resolve({ id: '5' }),
		});
		expect(response.status).toBe(409);
		expect(mockRevert).not.toHaveBeenCalled();
	});

	it('lets leaves:delete reverse and remove an approved application', async () => {
		mockCheckPermission.mockReturnValue(true);
		const app = appRow({
			status: 'approved',
			written_attendance: JSON.stringify(auditRow),
		});
		queueSnapshot(app);

		const response = await DELETE(deleteRequest('/?expected_status=approved'), {
			params: Promise.resolve({ id: '5' }),
		});
		expect(response.status).toBe(200);
		expect(mockRevert).toHaveBeenCalled();
		expect(mockRefresh).toHaveBeenCalledWith(
			expect.anything(),
			12,
			expect.arrayContaining(['2026-10-10'])
		);
	});

	it('fails a legacy approved reversal with a useful 409 code', async () => {
		mockCheckPermission.mockReturnValue(true);
		const app = appRow({
			employee_id: null,
			status: 'approved',
			written_attendance: JSON.stringify(auditRow),
		});
		mockDrizzleExecute
			.mockResolvedValueOnce(
				resultRows([{ user_id: 3, employee_id: null, status: 'approved' }])
			)
			.mockResolvedValueOnce(resultRows([app]))
			.mockResolvedValueOnce(resultRows([typeRow]));

		const response = await DELETE(deleteRequest(), {
			params: Promise.resolve({ id: '5' }),
		});
		expect(response.status).toBe(409);
		const payload = await response.json();
		expect(payload.code).toBe('employee_link_required');
		expect(mockRevert).not.toHaveBeenCalled();
	});

	it('returns 409 when the explicit expected_status no longer matches', async () => {
		const app = appRow();
		queueSnapshot(app);

		const response = await DELETE(deleteRequest('/?expected_status=approved'), {
			params: Promise.resolve({ id: '5' }),
		});
		expect(response.status).toBe(409);
		const payload = await response.json();
		expect(payload.code).toBe('stale_status');
	});

	it('returns 409 when the conditional delete updates no row', async () => {
		mockCheckPermission.mockReturnValue(true);
		const app = appRow({ status: 'rejected' });
		mockDrizzleExecute
			.mockResolvedValueOnce(
				resultRows([{ user_id: 3, employee_id: 12, status: 'rejected' }])
			)
			.mockResolvedValueOnce(resultRows([app]))
			.mockResolvedValueOnce(resultRows([typeRow]))
			.mockResolvedValueOnce(resultUpdate(0));

		const response = await DELETE(deleteRequest(), {
			params: Promise.resolve({ id: '5' }),
		});
		expect(response.status).toBe(409);
		const payload = await response.json();
		expect(payload.code).toBe('stale_status');
	});

	it('refuses a non-owner without the delete grant', async () => {
		mockDrizzleExecute.mockResolvedValueOnce(
			resultRows([{ user_id: 99, employee_id: 12, status: 'pending' }])
		);

		const response = await DELETE(deleteRequest(), {
			params: Promise.resolve({ id: '5' }),
		});
		expect(response.status).toBe(403);
		expect(mockDrizzleExecute).toHaveBeenCalledTimes(1);
	});
});
