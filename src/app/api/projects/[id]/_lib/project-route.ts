/**
 * Shared helpers for the project `[id]` deputation routes (client
 * deployments, deputation billing, deputation receipt, legacy manhours
 * review). One copy of the strict project identity and the common error
 * shapes, so every route resolves the canonical projects row key the same
 * way.
 */

/** JSON failure body shared by the project deputation routes. */
export function failure(
	status: number,
	error: string,
	code?: string
): Response {
	return Response.json(
		code ? { success: false, error, code } : { success: false, error },
		{ status }
	);
}

export function badRequest(error: string, code = 'invalid_input'): Response {
	return failure(400, error, code);
}

/**
 * Canonical numeric projects row key, mirroring the team route's choice:
 * the `id` column when the access-resolved row carries it, else
 * `project_id`. The value must be a positive integer — a coded
 * `project_id` (e.g. `PRJ-10`) never resolves as a numeric key.
 */
export function projectKey(
	project: Record<string, unknown>
): { column: 'id' | 'project_id'; value: number } | null {
	const column =
		project.id !== undefined && project.id !== null ? 'id' : 'project_id';
	const value = Number(project[column]);
	if (!Number.isInteger(value) || value <= 0) return null;
	return { column, value };
}

export function positiveInteger(value: unknown): number | null {
	if (typeof value === 'number') {
		return Number.isInteger(value) && value > 0 ? value : null;
	}
	if (typeof value === 'string' && value.trim() !== '') {
		const num = Number(value);
		return Number.isInteger(num) && num > 0 ? num : null;
	}
	return null;
}
