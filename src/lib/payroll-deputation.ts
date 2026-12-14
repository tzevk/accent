/**
 * The recorded deputation provenance of a Payroll Slip (#520, ADR 0041).
 *
 * One Payroll Run holds one slip per employee and work month, across both
 * pay streams. What separates a deputation slip from a regular one is not a
 * live deployment, stream label or hours total — those are mutable and a
 * later client-side change must never reclassify a recorded slip. It is the
 * stamp generation froze into the slip's own `calculation_snapshot`:
 *
 *   calculation_snapshot.deputation = {
 *     deployment_id, project_id, report_id, report_fingerprint,
 *     confirmed_hours, work_month,   // work_month as 'YYYY-MM-01'
 *   }
 *
 * Presence of that stamp marks the slip deputation for every reader and
 * writer; its absence (including every legacy snapshot taken before
 * deputation existed) is a regular slip. The stamp is recorded history:
 * classification never looks at current deployments, salary streams or the
 * confirmed hours it happens to carry — a confirmed zero is deputation
 * exactly like any positive month.
 *
 * This module is browser-safe: it imports nothing, so the admin UI and the
 * API routes classify slips through the same parser.
 */

/** The deputation provenance frozen into a slip's calculation snapshot. */
export interface PayrollDeputationStamp {
	deployment_id: number;
	project_id: number;
	report_id: number;
	report_fingerprint: string;
	confirmed_hours: number;
	/** First day of the work month the report covers, `YYYY-MM-01`. */
	work_month: string;
}

/** Short aliases for callers that prefer the domain nouns. */
export type DeputationStamp = PayrollDeputationStamp;
export type DeputationProvenance = PayrollDeputationStamp;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A calculation snapshot as an object, whatever shape the driver returned:
 * a JSON column arrives parsed, a text column arrives as a JSON string, and
 * anything else (null, a number, unparseable text) has no snapshot at all.
 */
function snapshotObject(value: unknown): Record<string, unknown> | null {
	if (typeof value === 'string') {
		const text = value.trim();
		if (!text) return null;
		try {
			const parsed: unknown = JSON.parse(text);
			return isPlainObject(parsed) ? parsed : null;
		} catch {
			return null;
		}
	}
	return isPlainObject(value) ? value : null;
}

/** A positive integer id, accepting the numeric strings a driver may hand back. */
function positiveInt(value: unknown): number | null {
	if (typeof value === 'number') {
		return Number.isSafeInteger(value) && value > 0 ? value : null;
	}
	if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
		const parsed = Number(value.trim());
		return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
	}
	return null;
}

/** Confirmed hours: a finite, non-negative number (zero included). */
function nonNegativeHours(value: unknown): number | null {
	if (typeof value === 'number') {
		return Number.isFinite(value) && value >= 0 ? value : null;
	}
	if (typeof value === 'string' && value.trim() !== '') {
		const parsed = Number(value.trim());
		return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
	}
	return null;
}

/** The work month as `YYYY-MM-01`; a bare `YYYY-MM` (or ISO datetime on the 1st) normalises. */
function workMonthDate(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const match = /^(\d{4})-(\d{2})(?:-(\d{2})(?:T.*)?)?$/.exec(value.trim());
	if (!match) return null;
	const month = Number(match[2]);
	if (month < 1 || month > 12) return null;
	// A day, when present, is the first of the month or it is not a work month.
	if (match[3] && match[3] !== '01') return null;
	return `${match[1]}-${match[2]}-01`;
}

/**
 * Whether a calculation snapshot carries a deputation stamp at all.
 *
 * This is the payment guard's classifier, so it fails closed: any
 * plain-object `deputation` value counts as provenance, even one whose
 * fields no longer validate. A slip a writer stamped deputation must never
 * fall back to regular treatment because a field was written imperfectly;
 * only absence of the stamp is regular. (Legacy slips have no snapshot or a
 * snapshot with no `deputation` key, and stay regular.)
 */
export function hasDeputationStamp(value: unknown): boolean {
	const snapshot = snapshotObject(value);
	if (!snapshot) return false;
	return isPlainObject(snapshot.deputation);
}

/** Alias of {@link hasDeputationStamp} for boolean classification call sites. */
export const isDeputationSnapshot = hasDeputationStamp;

/**
 * The deputation stamp recorded in a calculation snapshot, or null when the
 * snapshot carries none — including legacy snapshots, unparseable snapshots
 * and stamps whose contract fields do not validate. Numeric ids and hours
 * written as strings are coerced to numbers; extra stamp fields are dropped
 * so callers read exactly the contract shape.
 *
 * Prefer {@link hasDeputationStamp} to decide payability: it also catches
 * malformed stamps this parser refuses to type.
 */
export function deputationOfSnapshot(
	value: unknown
): PayrollDeputationStamp | null {
	const snapshot = snapshotObject(value);
	if (!snapshot) return null;
	const stamp = snapshot.deputation;
	if (!isPlainObject(stamp)) return null;

	const deploymentId = positiveInt(stamp.deployment_id);
	const projectId = positiveInt(stamp.project_id);
	const reportId = positiveInt(stamp.report_id);
	const fingerprint =
		typeof stamp.report_fingerprint === 'string' &&
		stamp.report_fingerprint.trim() !== ''
			? stamp.report_fingerprint.trim()
			: null;
	const confirmedHours = nonNegativeHours(stamp.confirmed_hours);
	const workMonth = workMonthDate(stamp.work_month);

	if (
		deploymentId === null ||
		projectId === null ||
		reportId === null ||
		fingerprint === null ||
		confirmedHours === null ||
		workMonth === null
	) {
		return null;
	}

	return {
		deployment_id: deploymentId,
		project_id: projectId,
		report_id: reportId,
		report_fingerprint: fingerprint,
		confirmed_hours: confirmedHours,
		work_month: workMonth,
	};
}
