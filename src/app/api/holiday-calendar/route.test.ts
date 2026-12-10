import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock DB and auth before the route import (Vitest hoists vi.mock above it).
const { mockDbConnect, mockExecute, mockRelease, mockGetCurrentUser } =
	vi.hoisted(() => ({
		mockDbConnect: vi.fn(),
		mockExecute: vi.fn(),
		mockRelease: vi.fn(),
		mockGetCurrentUser: vi.fn(),
	}));

vi.mock('@/utils/database', () => ({ dbConnect: mockDbConnect }));

vi.mock('@/utils/api-permissions', () => ({
	getCurrentUser: mockGetCurrentUser,
}));

import { GET } from '@/app/api/holiday-calendar/route';

const SESSION_USER = { id: 7, username: 'anyone' };

function calendarRequest(): Request {
	return new Request('http://localhost/api/holiday-calendar');
}

describe('GET /api/holiday-calendar', () => {
	beforeEach(() => {
		mockDbConnect.mockReset();
		mockExecute.mockReset();
		mockRelease.mockReset();
		mockGetCurrentUser.mockReset();
		mockDbConnect.mockResolvedValue({
			execute: mockExecute,
			release: mockRelease,
		});
	});

	it('ends an anonymous request with 401 and reads no holiday row', async () => {
		mockGetCurrentUser.mockResolvedValue(null);

		const res = await GET(calendarRequest());
		const body = await res.json();

		expect(res.status).toBe(401);
		expect(body).toEqual({ success: false, error: 'Unauthorized' });
		expect(mockDbConnect).not.toHaveBeenCalled();
		expect(mockExecute).not.toHaveBeenCalled();
	});

	it('lists active non-optional holidays oldest first in the documented shape', async () => {
		mockGetCurrentUser.mockResolvedValue(SESSION_USER);
		mockExecute.mockResolvedValue([
			[
				{ date: '2026-01-26', name: ' Republic Day ' },
				// Defensive normalization: a Date or timestamp-shaped value must
				// still lead to a 'YYYY-MM-DD' key, never a shifted marker.
				{ date: new Date('2026-03-04T00:00:00.000Z'), name: 'Holi' },
				{ date: '2026-08-15 00:00:00', name: 'Independence Day' },
			],
			[],
		]);

		const res = await GET(calendarRequest());
		const body = await res.json();

		expect(res.status).toBe(200);
		expect(body).toEqual({
			success: true,
			data: [
				{ date: '2026-01-26', name: 'Republic Day' },
				{ date: '2026-03-04', name: 'Holi' },
				{ date: '2026-08-15', name: 'Independence Day' },
			],
		});

		const statement = String(mockExecute.mock.calls[0]?.[0] ?? '');
		expect(statement).toContain('FROM holiday_master');
		expect(statement).toContain('is_active = 1');
		expect(statement).toContain('COALESCE(is_optional, 0) = 0');
		expect(statement).toContain('ORDER BY date ASC');
		expect(mockRelease).toHaveBeenCalledTimes(1);
	});

	it('answers a failed holiday read with 500 and still releases the connection', async () => {
		mockGetCurrentUser.mockResolvedValue(SESSION_USER);
		mockExecute.mockRejectedValue(new Error('holiday_master is gone'));
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

		const res = await GET(calendarRequest());
		const body = await res.json();

		expect(res.status).toBe(500);
		expect(body).toEqual({
			success: false,
			error: 'Failed to fetch holiday calendar',
		});
		expect(mockRelease).toHaveBeenCalledTimes(1);

		errorSpy.mockRestore();
	});
});
