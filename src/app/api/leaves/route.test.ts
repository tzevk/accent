import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mocks are hoisted before the route import.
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

const mockNotify = vi.fn(async () => {});
vi.mock('@/utils/notifications', () => ({
	notifyLeaveApprovers: (...args: unknown[]) => mockNotify(...args),
}));

const mockLockEmployee = vi.fn(async () => {});
const mockEnsureOverlap = vi.fn(async () => {});
const mockHolidays = vi.fn(async () => new Set<string>());
const mockApply = vi.fn();

vi.mock('@/utils/leave-helpers', async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		getActiveHolidaysInRange: (...args: unknown[]) => mockHolidays(...args),
		lockLeaveEmployee: (...args: unknown[]) => mockLockEmployee(...args),
		ensureNoLeaveOverlap: (...args: unknown[]) => mockEnsureOverlap(...args),
		applyApprovedLeave: (...args: unknown[]) => mockApply(...args),
	};
});

const { GET, POST } = await import('@/app/api/leaves/route');

type Row = Record<string, unknown>;

function resultRows(rows: Row[]) {
	return [rows, []] as const;
}

function resultInsert(insertId = 55) {
	return [{ affectedRows: 1, insertId }, []] as const;
}

function jsonRequest(
	url: string,
	body: unknown,
	method: 'POST' = 'POST'
): Request {
	return new Request(url, {
		method,
		headers: { 'content-type': 'application/json' },
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});
}

/** Render a Drizzle SQL object well enough to assert the clause it built. */
function sqlText(query: unknown): string {
	if (!query || typeof query !== 'object') return String(query ?? '');
	if (!('queryChunks' in query)) return '?';
	const chunks = query.queryChunks;
	if (!Array.isArray(chunks)) return '?';
	return chunks
		.map((chunk: unknown) => {
			if (!chunk || typeof chunk !== 'object') return String(chunk ?? '');
			if ('queryChunks' in chunk) return sqlText(chunk);
			if ('value' in chunk) {
				const value = chunk.value;
				if (Array.isArray(value)) return value.join('');
				if (value === null) return 'NULL';
				if (
					typeof value === 'string' ||
					typeof value === 'number' ||
					typeof value === 'boolean'
				) {
					return String(value);
				}
				return '?';
			}
			return '?';
		})
		.join(' ')
		.replace(/\s+/g, ' ');
}

const baseUser = { id: 7, full_name: 'Asha Rao', is_super_admin: false };

function authorized(user: Row = baseUser) {
	mockEnsurePermission.mockResolvedValue({ authorized: true, user });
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
	mockNotify.mockReset();
	mockApply.mockReset();
	authorized();
	mockCheckPermission.mockReturnValue(true);
	mockHolidays.mockResolvedValue(new Set<string>());
	mockLockEmployee.mockResolvedValue(undefined);
	mockEnsureOverlap.mockResolvedValue(undefined);
});

describe('GET /api/leaves', () => {
	it('defaults a non-approver to their own rows and returns has_more from limit+1', async () => {
		authorized();
		mockCheckPermission.mockImplementation(
			(_user: unknown, _resource: unknown, permission: unknown) =>
				permission === 'read'
		);
		mockDrizzleExecute.mockResolvedValueOnce(
			resultRows([
				{
					id: 3,
					user_id: 7,
					employee_id: 12,
					applicant_name: 'Asha Rao',
					leave_type_id: 2,
					leave_type_name: 'Paid Leave',
					leave_type_code: 'PL',
					is_paid: 1,
					start_date: '2026-10-09',
					end_date: '2026-10-12',
					half_day: 0,
					duration_days: '2.0',
					reason: 'Family',
					status: 'pending',
					reviewed_by: null,
					reviewer_name: null,
					reviewed_at: null,
					review_notes: null,
					created_at: '2026-10-01 10:00:00',
					sandwich_acknowledged_dates: '["2026-10-10","2026-10-11"]',
					applied_paid_days: '1.0',
					applied_unpaid_days: null,
					written_attendance: '{"secret":true}',
				},
				{ id: 2, user_id: 7, status: 'rejected' },
				{ id: 1, user_id: 7, status: 'approved' },
			])
		);

		const response = await GET(
			new Request('http://localhost/api/leaves?limit=2&page=1')
		);
		expect(response.status).toBe(200);
		const payload = await response.json();

		expect(payload.has_more).toBe(true);
		expect(payload.data).toHaveLength(2);
		expect(payload.data[0]).toMatchObject({
			id: 3,
			employee_id: 12,
			duration_days: 2,
			applied_paid_days: 1,
			applied_unpaid_days: null,
			sandwich_acknowledged_dates: ['2026-10-10', '2026-10-11'],
		});
		expect(payload.data[0].written_attendance).toBeUndefined();

		const query = sqlText(mockDrizzleExecute.mock.calls[0][0]);
		expect(query).toContain('la.user_id = 7');
		expect(query).toContain('LIMIT 3 OFFSET 0');
	});

	it('lets a read+approve caller list the team by default', async () => {
		authorized();
		mockCheckPermission.mockReturnValue(true);
		mockDrizzleExecute.mockResolvedValueOnce(
			resultRows([{ id: 3, user_id: 9, status: 'pending' }])
		);

		const response = await GET(new Request('http://localhost/api/leaves'));
		expect(response.status).toBe(200);
		const payload = await response.json();
		expect(payload.has_more).toBe(false);

		const query = sqlText(mockDrizzleExecute.mock.calls[0][0]);
		expect(query).not.toContain('la.user_id = 7');
	});

	it('supports status=live and order=reviewed without created_at ordering', async () => {
		authorized();
		mockCheckPermission.mockReturnValue(false);
		mockDrizzleExecute.mockResolvedValueOnce(
			resultRows([
				{ id: 4, status: 'approved', reviewed_at: '2026-10-02 11:00:00' },
			])
		);

		const response = await GET(
			new Request(
				'http://localhost/api/leaves?scope=mine&status=live&order=reviewed'
			)
		);
		expect(response.status).toBe(200);
		const query = sqlText(mockDrizzleExecute.mock.calls[0][0]);
		expect(query).toContain("la.status IN ('pending', 'approved')");
		expect(query).toContain('la.reviewed_at IS NOT NULL');
		expect(query).toContain('ORDER BY la.reviewed_at DESC, la.id DESC');
		expect(query).not.toContain('ORDER BY la.created_at DESC');
	});

	it('rejects scope=team without the effective approve grant', async () => {
		authorized();
		mockCheckPermission.mockImplementation(
			(_user: unknown, _resource: unknown, permission: unknown) =>
				permission === 'read'
		);

		const response = await GET(
			new Request('http://localhost/api/leaves?scope=team')
		);
		expect(response.status).toBe(403);
		expect(mockDrizzleExecute).not.toHaveBeenCalled();
	});

	it('rejects an unknown status instead of silently ignoring it', async () => {
		const response = await GET(
			new Request('http://localhost/api/leaves?status=deleted')
		);
		expect(response.status).toBe(400);
		expect(mockDrizzleExecute).not.toHaveBeenCalled();
	});

	it('passes through authorization failures without touching the DB', async () => {
		mockEnsurePermission.mockResolvedValue(
			new Response(JSON.stringify({ success: false }), { status: 403 })
		);

		const response = await GET(new Request('http://localhost/api/leaves'));
		expect(response.status).toBe(403);
		expect(mockDrizzleExecute).not.toHaveBeenCalled();
	});
});

const validBody = {
	leave_type_id: 2,
	start_date: '2026-10-09',
	end_date: '2026-10-12',
	half_day: false,
	reason: 'Family function',
	sandwich_acknowledged_dates: ['2026-10-10', '2026-10-11'],
};

function queueCreateSuccess() {
	mockDrizzleExecute
		.mockResolvedValueOnce(
			resultRows([
				{
					id: 7,
					employee_id: 12,
					vendor_id: null,
					account_type: 'employee',
					is_active: 1,
					status: 'active',
					isDelete: 0,
				},
			])
		)
		.mockResolvedValueOnce(
			resultRows([{ id: 2, name: 'Paid Leave', code: 'PL' }])
		)
		.mockResolvedValueOnce(resultInsert(55));
}

describe('POST /api/leaves', () => {
	it('creates a linked employee application under the shared mutex and returns 201', async () => {
		queueCreateSuccess();

		const response = await POST(
			jsonRequest('http://localhost/api/leaves', validBody)
		);
		expect(response.status).toBe(201);
		const payload = await response.json();

		expect(payload.data).toMatchObject({
			id: 55,
			user_id: 7,
			employee_id: 12,
			leave_type_id: 2,
			start_date: '2026-10-09',
			end_date: '2026-10-12',
			half_day: false,
			duration_days: 2,
			sandwich_days_count: 2,
			sandwich_days: ['2026-10-10', '2026-10-11'],
			status: 'pending',
			applied_paid_days: null,
			applied_unpaid_days: null,
		});
		expect(mockLockEmployee).toHaveBeenCalledWith(mockConn, 12);
		expect(mockEnsureOverlap).toHaveBeenCalledWith(
			mockConn,
			12,
			'2026-10-09',
			'2026-10-12'
		);
		expect(mockNotify).toHaveBeenCalledWith(
			expect.objectContaining({ durationDays: 4 })
		);
	});

	it('computes a single-date half-day as 0.5 without Sandwich extras', async () => {
		queueCreateSuccess();

		const response = await POST(
			jsonRequest('http://localhost/api/leaves', {
				...validBody,
				start_date: '2026-10-09',
				end_date: '2026-10-09',
				half_day: true,
				sandwich_acknowledged_dates: [],
			})
		);
		expect(response.status).toBe(201);
		const payload = await response.json();
		expect(payload.data).toMatchObject({
			duration_days: 0.5,
			half_day: true,
			sandwich_days_count: 0,
		});
	});

	it('accepts Earned Leave but rejects any other leave type', async () => {
		const account = resultRows([
			{ id: 7, employee_id: 12, account_type: 'employee', is_active: 1 },
		]);
		mockDrizzleExecute
			.mockResolvedValueOnce(account)
			.mockResolvedValueOnce(
				resultRows([{ id: 4, name: 'Earned Leave', code: 'EL' }])
			)
			.mockResolvedValueOnce(resultInsert(56));
		const earned = await POST(
			jsonRequest('http://localhost/api/leaves', validBody)
		);
		expect(earned.status).toBe(201);

		mockDrizzleExecute.mockReset();
		mockDrizzleExecute
			.mockResolvedValueOnce(account)
			.mockResolvedValueOnce(
				resultRows([{ id: 3, name: 'Casual Leave', code: 'CL' }])
			);
		const casual = await POST(
			jsonRequest('http://localhost/api/leaves', validBody)
		);
		expect(casual.status).toBe(400);
		expect((await casual.json()).code).toBe('leave_type_not_available');
		expect(mockDrizzleExecute).toHaveBeenCalledTimes(2);
	});

	it('rejects malformed JSON and a non-boolean half_day without DB work', async () => {
		const malformed = await POST(
			jsonRequest('http://localhost/api/leaves', '{')
		);
		expect(malformed.status).toBe(400);

		const halfDay = await POST(
			jsonRequest('http://localhost/api/leaves', {
				...validBody,
				half_day: 'false',
			})
		);
		expect(halfDay.status).toBe(400);
		expect(mockDrizzleExecute).not.toHaveBeenCalled();
	});

	it('rejects an account whose cached Employee link is no longer valid', async () => {
		mockDrizzleExecute.mockResolvedValueOnce(
			resultRows([
				{
					id: 7,
					employee_id: null,
					vendor_id: null,
					account_type: 'employee',
					is_active: 1,
					status: 'active',
					isDelete: 0,
				},
			])
		);

		const response = await POST(
			jsonRequest('http://localhost/api/leaves', validBody)
		);
		expect(response.status).toBe(409);
		const payload = await response.json();
		expect(payload.code).toBe('employee_link_required');
		expect(mockLockEmployee).not.toHaveBeenCalled();
		expect(mockEnsureOverlap).not.toHaveBeenCalled();
	});

	it('rejects ranged dates with no billable working day with a useful code', async () => {
		mockDrizzleExecute
			.mockResolvedValueOnce(
				resultRows([
					{
						id: 7,
						employee_id: 12,
						vendor_id: null,
						account_type: 'employee',
						is_active: 1,
						status: 'active',
						isDelete: 0,
					},
				])
			)
			.mockResolvedValueOnce(
				resultRows([{ id: 2, name: 'Paid Leave', code: 'PL' }])
			);

		const response = await POST(
			jsonRequest('http://localhost/api/leaves', {
				...validBody,
				start_date: '2026-10-10',
				end_date: '2026-10-11',
				sandwich_acknowledged_dates: [],
			})
		);
		expect(response.status).toBe(400);
		const payload = await response.json();
		expect(payload.code).toBe('no_billable_days');
	});

	it('requires the exact Sandwich date array when extras exist', async () => {
		mockDrizzleExecute
			.mockResolvedValueOnce(
				resultRows([
					{
						id: 7,
						employee_id: 12,
						vendor_id: null,
						account_type: 'employee',
						is_active: 1,
						status: 'active',
						isDelete: 0,
					},
				])
			)
			.mockResolvedValueOnce(
				resultRows([{ id: 2, name: 'Paid Leave', code: 'PL' }])
			);

		const response = await POST(
			jsonRequest('http://localhost/api/leaves', {
				...validBody,
				sandwich_acknowledged_dates: ['2026-10-10'],
			})
		);
		expect(response.status).toBe(400);
		const payload = await response.json();
		expect(payload.code).toBe('sandwich_acknowledgment_required');
		expect(payload.data.sandwich_dates).toEqual(['2026-10-10', '2026-10-11']);
	});

	it('rejects a missing acknowledgement for a Sandwich range', async () => {
		mockDrizzleExecute
			.mockResolvedValueOnce(
				resultRows([
					{
						id: 7,
						employee_id: 12,
						vendor_id: null,
						account_type: 'employee',
						is_active: 1,
						status: 'active',
						isDelete: 0,
					},
				])
			)
			.mockResolvedValueOnce(
				resultRows([{ id: 2, name: 'Paid Leave', code: 'PL' }])
			);

		const withoutAck = { ...validBody, sandwich_acknowledged_dates: undefined };
		const response = await POST(
			jsonRequest('http://localhost/api/leaves', withoutAck)
		);
		expect(response.status).toBe(400);
		const payload = await response.json();
		expect(payload.code).toBe('sandwich_acknowledgment_required');
	});

	it('maps a transaction overlap conflict to 409 without inserting', async () => {
		mockEnsureOverlap.mockRejectedValueOnce(
			Object.assign(new Error('Overlapping leave exists'), {
				status: 409,
				code: 'leave_overlap',
				data: { conflicting_id: 9 },
			})
		);
		mockDrizzleExecute
			.mockResolvedValueOnce(
				resultRows([
					{
						id: 7,
						employee_id: 12,
						vendor_id: null,
						account_type: 'employee',
						is_active: 1,
						status: 'active',
						isDelete: 0,
					},
				])
			)
			.mockResolvedValueOnce(
				resultRows([{ id: 2, name: 'Paid Leave', code: 'PL' }])
			);

		const response = await POST(
			jsonRequest('http://localhost/api/leaves', validBody)
		);
		expect(response.status).toBe(409);
		const payload = await response.json();
		expect(payload.code).toBe('leave_overlap');
		expect(payload.data).toEqual({ conflicting_id: 9 });
		expect(mockDrizzleExecute).toHaveBeenCalledTimes(2);
	});

	it('passes through a 403 authorization response', async () => {
		mockEnsurePermission.mockResolvedValue(
			new Response(JSON.stringify({ success: false }), { status: 403 })
		);

		const response = await POST(
			jsonRequest('http://localhost/api/leaves', validBody)
		);
		expect(response.status).toBe(403);
		expect(mockDrizzleExecute).not.toHaveBeenCalled();
	});
});
