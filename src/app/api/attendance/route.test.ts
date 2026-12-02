import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	mockExecute: vi.fn(),
	mockQuery: vi.fn(),
	mockRelease: vi.fn(),
	mockDbConnect: vi.fn(),
	mockWithTransaction: vi.fn(),
	mockEnsurePermission: vi.fn(),
	mockLockLeaveEmployee: vi.fn(),
	mockReverseLeaveBalances: vi.fn(),
	mockReconcileSandwich: vi.fn(),
	mockRefreshSummaries: vi.fn(),
	mockLegacyDates: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	dbConnect: mocks.mockDbConnect,
	withTransaction: mocks.mockWithTransaction,
}));
vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: mocks.mockEnsurePermission,
	RESOURCES: { EMPLOYEES: 'employees' },
	PERMISSIONS: { READ: 'read', UPDATE: 'update' },
}));
vi.mock('@/utils/leave-helpers', () => ({
	lockLeaveEmployee: mocks.mockLockLeaveEmployee,
	reverseLeaveBalances: mocks.mockReverseLeaveBalances,
}));
vi.mock('@/server/leaves/manual-sandwich', () => ({
	reconcileAttendanceSandwich: mocks.mockReconcileSandwich,
	approvedLegacyAttendanceDates: mocks.mockLegacyDates,
}));
vi.mock('@/server/leaves/attendance-summary', () => ({
	refreshAttendanceSummaries: mocks.mockRefreshSummaries,
}));

// Imported after vi.mock hoisting so the route captures the mocked boundaries.
const { GET, POST } = await import('@/app/api/attendance/route');

const db = {
	execute: mocks.mockExecute,
	query: mocks.mockQuery,
	release: mocks.mockRelease,
};

function postRequest(records: unknown[], month = '2026-08') {
	return new Request('http://localhost/api/attendance', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ attendance_records: records, month }),
	});
}

function attendanceRow(overrides: Record<string, unknown> = {}) {
	return {
		id: 1,
		employee_id: 1,
		attendance_date: '2026-08-10',
		status: 'CL',
		overtime_hours: 0,
		is_weekly_off: 0,
		is_holiday: 0,
		remarks: null,
		in_time: null,
		out_time: null,
		idle_time: 0,
		leave_days: null,
		leave_application_id: null,
		sandwich_original_status: null,
		sandwich_leave_type_id: null,
		sandwich_balance_days: null,
		...overrides,
	};
}

function postedRow(overrides: Record<string, unknown> = {}) {
	return {
		employee_id: 1,
		attendance_date: '2026-08-10',
		status: 'CL',
		overtime_hours: 0,
		is_weekly_off: 0,
		is_holiday: 0,
		...overrides,
	};
}

describe('attendance punch merge (ADR-0007)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.mockDbConnect.mockResolvedValue(db);
		mocks.mockEnsurePermission.mockResolvedValue({
			authorized: true,
			response: null,
		});
	});

	it('merges punch-derived times into stored days and returns punchDays', async () => {
		mocks.mockExecute.mockResolvedValueOnce([
			[
				{
					id: 1,
					employee_id: 12,
					attendance_date: '2026-08-12',
					status: 'P',
					overtime_hours: 0,
					is_weekly_off: 0,
					is_holiday: 0,
					remarks: null,
					in_time: '09:00:00',
					out_time: '17:00:00',
					idle_time: 0,
					employee_code: 'EMP-010',
					first_name: 'Priya',
					last_name: 'P',
					department: 'Ops',
				},
			],
			[],
		]);
		mocks.mockExecute.mockResolvedValueOnce([
			[
				{
					employee_id: 12,
					log_date: '2026-08-12 19:45:00',
					direction: null,
				},
				{
					employee_id: 12,
					log_date: '2026-08-12 09:15:00',
					direction: null,
				},
			],
			[],
		]);

		const response = await GET(
			new Request('http://localhost/api/attendance?month=2026-08')
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		const day = body.summary[0].days['2026-08-12'];
		expect(day.in_time).toBe('09:15');
		expect(day.out_time).toBe('19:45');
		expect(day.overtime_hours).toBe(2.5);
		expect(body.punchDays['12']['2026-08-12']).toEqual({
			in_time: '09:15',
			out_time: '19:45',
			overtime_hours: 2.5,
		});
		for (const [sql] of mocks.mockExecute.mock.calls) {
			expect(String(sql).trim().toUpperCase()).not.toMatch(
				/^(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)/
			);
		}
	});

	it('passes leave_days through each summary day for fractional summaries', async () => {
		mocks.mockExecute.mockResolvedValueOnce([
			[
				{
					id: 3,
					employee_id: 14,
					attendance_date: '2026-08-14',
					status: 'CL',
					overtime_hours: 0,
					is_weekly_off: 0,
					is_holiday: 0,
					remarks: null,
					in_time: null,
					out_time: null,
					idle_time: 0,
					leave_days: '0.50',
					employee_code: 'EMP-012',
					first_name: 'Neha',
					last_name: 'R',
					department: 'Ops',
				},
			],
			[],
		]);
		mocks.mockExecute.mockResolvedValueOnce([[], []]);

		const response = await GET(
			new Request('http://localhost/api/attendance?month=2026-08')
		);
		const body = await response.json();
		expect(body.summary[0].days['2026-08-14'].leave_days).toBe(0.5);
	});

	it('never derives OT on an authored Half Day and flags nothing extra', async () => {
		mocks.mockExecute.mockResolvedValueOnce([
			[
				{
					id: 2,
					employee_id: 13,
					attendance_date: '2026-08-13',
					status: 'HD',
					overtime_hours: 0,
					is_weekly_off: 0,
					is_holiday: 0,
					remarks: null,
					in_time: null,
					out_time: null,
					idle_time: 0,
					employee_code: 'EMP-011',
					first_name: 'Arjun',
					last_name: 'A',
					department: 'Ops',
				},
			],
			[],
		]);
		mocks.mockExecute.mockResolvedValueOnce([
			[
				{
					employee_id: 13,
					log_date: '2026-08-13 09:00:00',
					direction: 'in',
				},
				{
					employee_id: 13,
					log_date: '2026-08-13 19:00:00',
					direction: 'out',
				},
			],
			[],
		]);

		const response = await GET(
			new Request('http://localhost/api/attendance?month=2026-08')
		);
		const body = await response.json();
		const day = body.summary[0].days['2026-08-13'];
		expect(day.in_time).toBe('09:00');
		expect(day.out_time).toBe('19:00');
		expect(day.overtime_hours).toBe(0);
		expect(body.punchDays['13']['2026-08-13'].in_time).toBe('09:00');
	});
});

describe('attendance bulk save', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.mockDbConnect.mockResolvedValue(db);
		mocks.mockWithTransaction.mockImplementation(
			async (callback: (connection: typeof db) => unknown) => callback(db)
		);
		mocks.mockEnsurePermission.mockResolvedValue({
			authorized: true,
			response: null,
		});
		mocks.mockQuery.mockResolvedValue([[], []]);
		mocks.mockLockLeaveEmployee.mockResolvedValue(undefined);
		mocks.mockReconcileSandwich.mockResolvedValue({
			converted: [],
			reversed: [],
			touchedDates: [],
		});
		mocks.mockLegacyDates.mockResolvedValue(new Set());
	});

	it('rejects duplicate Employee/date rows before opening a transaction', async () => {
		const response = await POST(
			postRequest([postedRow(), postedRow({ status: 'P' })])
		);
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body.error).toContain('Duplicate attendance row');
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('locks Employees in ascending order and uses READ COMMITTED', async () => {
		mocks.mockQuery.mockResolvedValueOnce([
			[
				attendanceRow({ employee_id: 2, status: 'P' }),
				attendanceRow({ employee_id: 1, status: 'P' }),
			],
			[],
		]);

		const response = await POST(
			postRequest([
				postedRow({ employee_id: 2, status: 'P' }),
				postedRow({ employee_id: 1, status: 'P' }),
			])
		);

		expect(response.status).toBe(200);
		expect(mocks.mockLockLeaveEmployee.mock.calls).toEqual([
			[db, 1],
			[db, 2],
		]);
		expect(mocks.mockWithTransaction).toHaveBeenCalledWith(
			expect.any(Function),
			{
				isolation: 'READ COMMITTED',
			}
		);
	});

	it('skips an unchanged protected application row even with half-day metadata', async () => {
		mocks.mockQuery.mockResolvedValueOnce([
			[
				attendanceRow({
					status: 'CL',
					leave_days: '0.50',
					leave_application_id: 44,
					is_weekly_off: 1,
				}),
			],
			[],
		]);

		const response = await POST(postRequest([postedRow({ status: 'CL' })]));
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.successCount).toBe(1);
		expect(body.conflicts).toBeUndefined();
		// Only the initial read ran; the protected row was not rewritten.
		expect(mocks.mockQuery).toHaveBeenCalledTimes(1);
	});

	it('returns 409 and keeps the row when a protected application row differs', async () => {
		mocks.mockQuery.mockResolvedValueOnce([
			[
				attendanceRow({
					status: 'CL',
					leave_application_id: 44,
				}),
			],
			[],
		]);

		const response = await POST(postRequest([postedRow({ status: 'P' })]));
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('ATTENDANCE_PROTECTED_ROWS');
		expect(body.conflictCount).toBe(1);
		expect(body.conflicts[0]).toMatchObject({
			employee_id: 1,
			attendance_date: '2026-08-10',
			reason: 'leave-application',
		});
		expect(mocks.mockQuery).toHaveBeenCalledTimes(1);
	});

	it('protects a legacy Leave #N row whose approved application matches', async () => {
		mocks.mockQuery.mockResolvedValueOnce([
			[
				attendanceRow({
					status: 'CL',
					remarks: 'Leave #12',
					leave_application_id: null,
				}),
			],
			[],
		]);
		mocks.mockLegacyDates.mockResolvedValue(new Set(['2026-08-10']));

		const response = await POST(postRequest([postedRow({ status: 'P' })]));

		expect(response.status).toBe(409);
		expect((await response.json()).conflicts[0].reason).toBe(
			'legacy-leave-application'
		);
	});

	it('writes changed rows, reconciles, and refreshes summaries', async () => {
		mocks.mockQuery.mockResolvedValue([{}, []]);
		mocks.mockReconcileSandwich.mockResolvedValue({
			converted: [
				{
					employee_id: 1,
					attendance_date: '2026-08-10',
					from: 'WO',
					to: 'CL',
				},
			],
			reversed: [],
			touchedDates: ['2026-08-10'],
		});

		const response = await POST(postRequest([postedRow({ status: 'P' })]));
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.sandwichConverted).toEqual([
			{
				employee_id: 1,
				attendance_date: '2026-08-10',
				from: 'WO',
				to: 'CL',
			},
		]);
		const written = mocks.mockQuery.mock.calls
			.map(([query]) => String(query.sql))
			.find((query) => query.includes('INSERT INTO employee_attendance'));
		expect(written ?? '').toContain('INSERT INTO employee_attendance');
		expect(mocks.mockRefreshSummaries).toHaveBeenCalledWith(db, 1, [
			'2026-08-10',
		]);
	});

	it('reverses the specific debit before editing a derived conversion row', async () => {
		mocks.mockQuery.mockResolvedValueOnce([
			[
				attendanceRow({
					status: 'CL',
					is_weekly_off: 1,
					leave_days: '1.0',
					sandwich_original_status: 'WO',
					sandwich_leave_type_id: 7,
					sandwich_balance_days: '1.0',
				}),
			],
			[],
		]);
		mocks.mockQuery.mockResolvedValue([{}, []]);

		const response = await POST(postRequest([postedRow({ status: 'P' })]));
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(mocks.mockReverseLeaveBalances).toHaveBeenCalledWith(db, 1, [
			{ leave_type_id: 7, year: 2026, days: 1 },
		]);
		expect(body.sandwichReversed).toEqual([
			{
				employee_id: 1,
				attendance_date: '2026-08-10',
				from: 'CL',
				to: 'WO',
			},
		]);
	});

	it('keeps a derived conversion when only its non-status fields change', async () => {
		mocks.mockQuery.mockResolvedValueOnce([
			[
				attendanceRow({
					status: 'CL',
					overtime_hours: 0,
					is_weekly_off: 1,
					leave_days: '1.0',
					sandwich_original_status: 'WO',
					sandwich_leave_type_id: 7,
					sandwich_balance_days: '1.0',
				}),
			],
			[],
		]);
		mocks.mockQuery.mockResolvedValue([{}, []]);

		const response = await POST(
			postRequest([postedRow({ status: 'CL', overtime_hours: 2 })])
		);

		expect(response.status).toBe(200);
		expect(mocks.mockReverseLeaveBalances).not.toHaveBeenCalled();
		const updateSql = mocks.mockQuery.mock.calls
			.map(([query]) => String(query.sql))
			.find((query) => query.includes('ON DUPLICATE KEY UPDATE'));
		expect(updateSql ?? '').not.toContain('sandwich_original_status = NULL');
	});

	it('does not re-charge an unchanged derived conversion', async () => {
		mocks.mockQuery.mockResolvedValueOnce([
			[
				attendanceRow({
					status: 'CL',
					is_weekly_off: 1,
					leave_days: '1.0',
					sandwich_original_status: 'WO',
					sandwich_leave_type_id: 7,
					sandwich_balance_days: '1.0',
				}),
			],
			[],
		]);

		const response = await POST(postRequest([postedRow({ status: 'CL' })]));

		expect(response.status).toBe(200);
		expect(mocks.mockReverseLeaveBalances).not.toHaveBeenCalled();
		expect(mocks.mockQuery).toHaveBeenCalledTimes(1);
	});
});
