export interface ApiErrorInit {
	status?: number;
	details?: unknown;
	retryAfter?: number | null;
	url?: string | null;
	method?: string | null;
}

export declare class ApiError extends Error {
	readonly status: number;
	readonly details: unknown;
	/** Retry-After header converted to whole seconds, or null when absent. */
	readonly retryAfter: number | null;
	readonly url: string | null;
	readonly method: string | null;
	constructor(message: string, init?: ApiErrorInit);
}

export function apiGet<T = unknown>(
	url: string,
	params?: Record<string, unknown>
): Promise<T>;
export function apiPost<T = unknown>(url: string, body?: unknown): Promise<T>;
export function apiPut<T = unknown>(url: string, body?: unknown): Promise<T>;
export function apiDelete<T = unknown>(url: string, body?: unknown): Promise<T>;
export function apiSend<T = unknown>(
	url: string,
	method: string,
	body?: unknown
): Promise<T>;
