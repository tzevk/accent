/**
 * Error raised for a non-2xx API response.
 *
 * - `status` is the HTTP status code.
 * - `details` is the parsed JSON response body when it is valid JSON, else null.
 * - `retryAfter` is the Retry-After header interpreted as whole seconds.
 */
export class ApiError extends Error {
	constructor(
		message,
		{
			status = 0,
			details = null,
			retryAfter = null,
			url = null,
			method = null,
		} = {}
	) {
		super(message);
		this.name = 'ApiError';
		this.status = status;
		this.details = details;
		this.retryAfter = retryAfter;
		this.url = url;
		this.method = method;
	}
}

async function readErrorDetails(res) {
	let text;
	try {
		text = await res.text();
	} catch {
		text = undefined;
	}
	if (typeof text === 'string' && text.length > 0) {
		try {
			return JSON.parse(text);
		} catch {
			// Do not surface raw HTML or stack traces as details.
			return null;
		}
	}
	// Response-like callers may expose only json().
	if (typeof res.json === 'function') {
		try {
			return await res.json();
		} catch {
			return null;
		}
	}
	return null;
}

function messageFromDetails(details) {
	if (!details || typeof details !== 'object') return null;
	for (const candidate of [details.error, details.message]) {
		if (typeof candidate === 'string' && candidate.trim()) {
			return candidate.trim();
		}
	}
	return null;
}

function parseRetryAfter(res) {
	const raw = res.headers?.get?.('retry-after');
	if (!raw) return null;
	const seconds = Number(raw);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.ceil(seconds);
	}
	const date = Date.parse(raw);
	if (Number.isNaN(date)) return null;
	return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

async function throwApiError(res, url, method) {
	const details = await readErrorDetails(res);
	throw new ApiError(
		messageFromDetails(details) ?? `Request failed (${res.status})`,
		{
			status: res.status,
			details,
			retryAfter: parseRetryAfter(res),
			url,
			method,
		}
	);
}

export async function apiGet(url, params) {
	let qs = '';
	if (params) {
		const usp = new URLSearchParams();
		Object.entries(params).forEach(([k, v]) => {
			if (v !== undefined && v !== null && v !== '' && v !== 'all') {
				usp.append(k, String(v));
			}
		});
		const s = usp.toString();
		if (s) qs = `?${s}`;
	}
	const res = await fetch(`${url}${qs}`, {
		credentials: 'include',
		headers: { 'Cache-Control': 'no-cache' },
	});
	if (!res.ok) {
		await throwApiError(res, url, 'GET');
	}
	return res.json();
}

export async function apiSend(url, method, body) {
	const multipart = body instanceof FormData;
	const res = await fetch(url, {
		method,
		credentials: 'include',
		headers: multipart ? undefined : { 'Content-Type': 'application/json' },
		body: multipart
			? body
			: body === undefined
				? undefined
				: JSON.stringify(body),
	});
	if (!res.ok) {
		await throwApiError(res, url, method);
	}
	return res.json();
}

export const apiPost = (url, body) => apiSend(url, 'POST', body);
export const apiPut = (url, body) => apiSend(url, 'PUT', body);
export const apiDelete = (url, body) => apiSend(url, 'DELETE', body);
