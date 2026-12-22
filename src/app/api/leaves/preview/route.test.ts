import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mocks are hoisted before the route import.
const mockDrizzleExecute = vi.fn();
const mockRelease = vi.fn();
const mockConn = { execute: vi.fn(), release: mockRelease };

vi.mock('@/utils/database', () => ({
	dbConnect: vi.fn(async () => mockConn),
}));

vi.mock('drizzle-orm/mysql2', () => ({
	drizzle: vi.fn(() => ({ execute: mockDrizzleExecute })),
}));

const mockGetCurrentUser = vi.fn();
vi.mock('@/utils/api-permissions', () => ({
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

const mockHolidays = vi.fn(async () => new Set<string>());
const mockEstimate = vi.fn();

vi.mock('@/utils/leave-helpers', async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		getActiveHolidaysInRange: (...args: unknown[]) => mockHolidays(...args),
		estimateUnpaidLeaveDays: (...args: unknown[]) => mockEstimate(...args),
	};
});

const { GET } = await import('@/app/api/leaves/preview/route');
const { LeaveConflict } = await import('@/utils/leave-helpers');

function previewRequest(params: Record<string, string> = {}): Request {
	const url = new URL('http://localhost/api/leaves/preview');
	url.searchParams.set('start_date', '2026-08-25');
	url.searchParams.set('end_date', '2026-08-26');
	url.searchParams.set('half_day', 'false');
	for (const [key, value] of Object.entries(params)) {
		url.searchParams.set(key, value);
	}
	return new Request(url);
}

const baseUser = { id: 7, full_name: 'Asha Rao', is_super_admin: false };

const paidTypeRow = {
	employee_id: 12,
	leave_type_id: 3,
	code: 'PL',
	is_paid: 1,
	requires_balance: 1,
	default_annual_quota: 21,
};

function grants(options: { create?: boolean; approve?: boolean } = {}) {
	const create = options.create ?? true;
	const approve = options.approve ?? false;
	mockCheckPermission.mockImplementation(
		(_user: unknown, _resource: unknown, permission: unknown) =>
			permission === 'create'
				? create
				: permission === 'approve'
					? approve
					: false
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	mockDrizzleExecute.mockReset();
	mockGetCurrentUser.mockReset();
	mockCheckPermission.mockReset();
	mockHolidays.mockReset();
	mockEstimate.mockReset();
	mockGetCurrentUser.mockResolvedValue(baseUser);
	mockHolidays.mockResolvedValue(new Set<string>());
	grants();
});

describe('GET /api/leaves/preview', () => {
	it('returns null unpaid days without extra queries when no type is given', async () => {
		const response = await GET(previewRequest());
		const body = await response.json();
		expect(response.status).toBe(200);
		expect(body.data).toEqual({
			duration_days: 2,
			sandwich_dates: [],
			unpaid_days: null,
		});
		expect(mockDrizzleExecute).not.toHaveBeenCalled();
		expect(mockEstimate).not.toHaveBeenCalled();
	});

	it('estimates for the caller linked Employee and leave type', async () => {
		mockDrizzleExecute.mockResolvedValueOnce([[paidTypeRow], []] as const);
		mockEstimate.mockResolvedValueOnce(2);

		const response = await GET(previewRequest({ leave_type_id: '3' }));
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.unpaid_days).toBe(2);
		expect(mockEstimate).toHaveBeenCalledWith(
			mockConn,
			12,
			expect.objectContaining({ leave_type_id: 3, code: 'PL' }),
			{ startDate: '2026-08-25', endDate: '2026-08-26', halfDay: false },
			expect.any(Set)
		);
	});

	it('returns null when the caller has no live Employee or active type', async () => {
		mockDrizzleExecute.mockResolvedValueOnce([[], []] as const);

		const response = await GET(previewRequest({ leave_type_id: '3' }));
		const body = await response.json();

		expect(body.data.unpaid_days).toBeNull();
		expect(mockEstimate).not.toHaveBeenCalled();
	});

	it('rejects application_id without approve before estimating', async () => {
		grants({ create: true, approve: false });

		const response = await GET(previewRequest({ application_id: '9' }));
		const body = await response.json();

		expect(response.status).toBe(403);
		expect(body.success).toBe(false);
		expect(mockDrizzleExecute).not.toHaveBeenCalled();
		expect(mockEstimate).not.toHaveBeenCalled();
	});

	it('rejects both selectors together', async () => {
		grants({ create: true, approve: true });

		const response = await GET(
			previewRequest({ leave_type_id: '3', application_id: '9' })
		);

		expect(response.status).toBe(400);
		expect(mockDrizzleExecute).not.toHaveBeenCalled();
	});

	it('rejects a selector that is not a positive integer', async () => {
		const response = await GET(previewRequest({ leave_type_id: '0' }));
		expect(response.status).toBe(400);
		expect(mockDrizzleExecute).not.toHaveBeenCalled();
	});

	it('estimates for a stored application and returns 404 when it is gone', async () => {
		grants({ create: true, approve: true });
		mockDrizzleExecute.mockResolvedValueOnce([
			[{ ...paidTypeRow, employee_id: 44 }],
			[],
		] as const);
		mockEstimate.mockResolvedValueOnce(1);

		const found = await GET(previewRequest({ application_id: '9' }));
		expect((await found.json()).data.unpaid_days).toBe(1);
		expect(mockEstimate.mock.calls[0][1]).toBe(44);

		mockDrizzleExecute.mockResolvedValueOnce([[], []] as const);
		const missing = await GET(previewRequest({ application_id: '10' }));
		expect(missing.status).toBe(404);
	});

	it('keeps the date preview when the balance estimate conflicts', async () => {
		mockDrizzleExecute.mockResolvedValueOnce([[paidTypeRow], []] as const);
		mockEstimate.mockRejectedValueOnce(
			new LeaveConflict(409, 'leave_balance_inconsistent')
		);

		const response = await GET(previewRequest({ leave_type_id: '3' }));
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data).toEqual({
			duration_days: 2,
			sandwich_dates: [],
			unpaid_days: null,
		});
	});
});
