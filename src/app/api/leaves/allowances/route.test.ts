import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	ensurePermission: vi.fn(),
	withTransaction: vi.fn(),
	dbConnect: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	dbConnect: mocks.dbConnect,
	withTransaction: mocks.withTransaction,
}));
vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: mocks.ensurePermission,
	RESOURCES: { LEAVES: 'leaves' },
	PERMISSIONS: { UPDATE: 'update' },
}));
vi.mock('@/utils/activity-logger', () => ({ logActivity: vi.fn() }));

const { GET, PATCH, PUT } = await import('@/app/api/leaves/allowances/route');

function request(method: string, body?: unknown): Request {
	return new Request('http://localhost/api/leaves/allowances', {
		method,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

const valid = { employee_id: 3, year: 2026, paid_days: 21, earned_days: 2.5 };

beforeEach(() => {
	vi.clearAllMocks();
	mocks.ensurePermission.mockResolvedValue({
		authorized: true,
		user: { id: 1 },
	});
});

describe('/api/leaves/allowances', () => {
	it.each([
		['GET', () => GET(request('GET'))],
		['PUT', () => PUT(request('PUT', valid))],
		['PATCH', () => PATCH(request('PATCH', { paid_days: 24 }))],
	])(
		'%s needs leaves:update and touches no data without it',
		async (_, call) => {
			mocks.ensurePermission.mockResolvedValue(
				new Response(null, { status: 403 })
			);
			expect((await call()).status).toBe(403);
			expect(mocks.ensurePermission).toHaveBeenCalledWith(
				expect.anything(),
				'leaves',
				'update'
			);
			expect(mocks.dbConnect).not.toHaveBeenCalled();
			expect(mocks.withTransaction).not.toHaveBeenCalled();
		}
	);

	it.each([
		['negative days', { ...valid, earned_days: -1 }],
		['more than a year', { ...valid, paid_days: 366 }],
		['a quarter day', { ...valid, earned_days: 1.25 }],
		['text days', { ...valid, paid_days: '21' }],
		['a missing employee', { ...valid, employee_id: undefined }],
	])('rejects %s before writing', async (_, body) => {
		expect((await PUT(request('PUT', body))).status).toBe(400);
		expect(mocks.withTransaction).not.toHaveBeenCalled();
	});

	it('rejects a malformed yearly total before writing', async () => {
		expect((await PATCH(request('PATCH', { paid_days: null }))).status).toBe(
			400
		);
		expect(mocks.withTransaction).not.toHaveBeenCalled();
	});
});
