import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, apiGet, apiPost, apiSend } from '@/lib/api-client';

const fetchMock = vi.fn();

function jsonResponse(
	body: unknown,
	status = 200,
	headers: Record<string, string> = {}
): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', ...headers },
	});
}

async function captureError(promise: Promise<unknown>): Promise<ApiError> {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(ApiError);
		return error as ApiError;
	}
	throw new Error('Expected the API request to fail');
}

beforeEach(() => {
	fetchMock.mockReset();
	vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('api request failures', () => {
	it('keeps the server message, status, and parsed details', async () => {
		const details = {
			success: false,
			error: 'Forbidden by policy',
			data: { reason: 'missing leaves:read' },
		};
		fetchMock.mockResolvedValue(jsonResponse(details, 403));

		const error = await captureError(apiGet('/api/leaves'));

		expect(error).toBeInstanceOf(Error);
		expect(error.name).toBe('ApiError');
		expect(error.message).toBe('Forbidden by policy');
		expect(error.status).toBe(403);
		expect(error.details).toEqual(details);
		expect(error.retryAfter).toBeNull();
		expect(error.method).toBe('GET');
		expect(error.url).toBe('/api/leaves');
	});

	it('reads Retry-After seconds from a rate-limited response', async () => {
		fetchMock.mockResolvedValue(
			jsonResponse({ success: false, error: 'Slow down' }, 429, {
				'Retry-After': '45',
			})
		);

		const error = await captureError(
			apiPost('/api/leaves', { leave_type_id: 1 })
		);

		expect(error.status).toBe(429);
		expect(error.message).toBe('Slow down');
		expect(error.retryAfter).toBe(45);
	});

	it('converts an HTTP-date Retry-After header to whole seconds', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-02T00:00:00Z'));
		fetchMock.mockResolvedValue(
			jsonResponse({ error: 'Busy' }, 503, {
				'Retry-After': new Date('2026-12-02T00:01:30Z').toUTCString(),
			})
		);

		const error = await captureError(apiSend('/api/leaves', 'PUT', {}));

		expect(error.status).toBe(503);
		expect(error.retryAfter).toBe(90);
	});

	it('does not expose a non-JSON response body as details', async () => {
		fetchMock.mockResolvedValue(
			new Response('<html>database credentials leaked</html>', {
				status: 503,
				headers: { 'Content-Type': 'text/html' },
			})
		);

		const error = await captureError(apiGet('/api/leaves'));

		expect(error.message).toBe('Request failed (503)');
		expect(error.details).toBeNull();
	});

	it('preserves a network error message instead of replacing it', async () => {
		fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

		await expect(apiGet('/api/leaves')).rejects.toThrow('Failed to fetch');
	});
});

describe('api request success', () => {
	it('sends the expected query parameters and returns the payload', async () => {
		const payload = { success: true, data: [{ id: 9 }], has_more: false };
		fetchMock.mockResolvedValue(jsonResponse(payload));

		const result = await apiGet('/api/leaves', {
			scope: 'mine',
			page: 2,
			empty: '',
			all: 'all',
		});

		expect(result).toEqual(payload);
		expect(fetchMock).toHaveBeenCalledWith(
			'/api/leaves?scope=mine&page=2',
			expect.objectContaining({ credentials: 'include' })
		);
	});
});
