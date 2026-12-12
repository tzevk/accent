/**
 * Monthly Timesheet submission — the Employee's deliberate payroll record.
 *
 * An Employee submits one IST month from My Timesheet. Submission freezes the
 * exact Payable Hours and the recorded work evidence behind them. Payroll
 * consumes a submission; it never recomputes wages from whatever was last
 * saved. A later correction appends a new submitted version, so a Payroll Slip
 * that already consumed a version keeps its recorded figures.
 *
 * This module is pure: no database, framework, or clock reads. Server storage
 * lives in `src/server/timesheet-submission/store.ts`.
 *
 * ## Consumer contract for payroll (#492)
 *
 * - `payable_hours` is the canonical decimal value for the month, 4 decimal
 *   places. Price hourly wages from this value, not from a live Timesheet read.
 * - `entries` and `assignments` are the recorded evidence reviewed at
 *   submission time. They are the same effective Daily Entries the Timesheet
 *   report reads: historical Daily Activity Entries plus Work Period slices
 *   split at IST midnight. Attendance-derived hours are never included.
 * - A Payroll Slip consumes at most one submission version. Use the server
 *   store's `markTimesheetPayrolled` transition; never update the row directly.
 * - `status: 'payrolled'` means a submitted Payroll Slip already recorded this
 *   version's wages and no later run may count it again.
 * - Only the highest `version` for an Employee and month is current. Older
 *   rows are retained evidence: `superseded` was replaced before payroll used
 *   it, `payrolled` was already recorded by a slip.
 */

/** Stored lifecycle of one submitted Timesheet version. */
export const TIMESHEET_SUBMISSION_STATUSES = [
	'submitted',
	'superseded',
	'payrolled',
] as const;

export type TimesheetSubmissionStatus =
	(typeof TIMESHEET_SUBMISSION_STATUSES)[number];

/**
 * Named reasons a submission cannot be recorded. A failed or ambiguous work
 * read is never treated as zero; a successful read with no entries is a
 * genuine zero and still requires the explicit submit action.
 */
export type TimesheetSubmissionProblem =
	| 'employee_not_linked'
	| 'employee_identity_forbidden'
	| 'month_invalid'
	| 'work_read_failed'
	| 'work_evidence_invalid';

/** One recorded day of pay-relevant work, in hours. */
export interface TimesheetEvidenceEntry {
	/** IST calendar day, `YYYY-MM-DD`. */
	date: string;
	/** Positive elapsed hours. The snapshot total rounds once, to 4 dp. */
	hours: number;
}

/** Evidence from one Project Activity assignment that contributed hours. */
export interface TimesheetEvidenceAssignment {
	assignment_id: string;
	project_id: number | null;
	project_code: string | null;
	project_name: string | null;
	activity_name: string;
	discipline_name: string | null;
	entries: TimesheetEvidenceEntry[];
}

/**
 * The immutable evidence reviewed when the Employee submitted the month.
 * `payable_hours` is the decimal string stored beside this snapshot, so the
 * hours a Payroll Slip prices and the evidence it explains can never disagree.
 */
export interface TimesheetEvidenceSnapshot {
	/** The only accepted evidence source: effective Daily Entries. */
	source: 'logged_activity_assignments.daily_entries';
	employee_id: number;
	/** `YYYY-MM`. */
	month: string;
	/** 4-decimal-place hours, as a string to preserve the stored value. */
	payable_hours: string;
	/** Month entries from every contributing assignment, date ascending. */
	entries: TimesheetEvidenceEntry[];
	/** The same entries grouped by the assignment that recorded them. */
	assignments: TimesheetEvidenceAssignment[];
	/** When the evidence was read, ISO 8601 UTC. */
	read_at: string;
}

/** A persisted submission version. */
export interface TimesheetSubmissionRecord {
	id: number;
	employee_id: number;
	/** `YYYY-MM`. */
	month: string;
	version: number;
	status: TimesheetSubmissionStatus;
	/** Canonical 4-decimal hours, as returned by the decimal column. */
	payable_hours: string;
	/** Null only when stored evidence cannot be decoded; do not price it. */
	evidence: TimesheetEvidenceSnapshot | null;
	submitted_by: number;
	submitted_at: string;
	payroll_slip_id: number | null;
	payrolled_at: string | null;
}

/** Client-safe projection; `payable_hours` is a number for display. */
export interface TimesheetSubmissionSummary {
	id: number;
	month: string;
	version: number;
	status: TimesheetSubmissionStatus;
	payable_hours: number;
	submitted_at: string;
	submitted_by: number;
	payroll_slip_id: number | null;
}

const SUBMISSION_MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const ENTRY_DAY = /^(\d{4}-\d{2}-\d{2})/;

/** Validate a request/business month value, returning `YYYY-MM` or null. */
export function normalizeSubmissionMonth(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const match = SUBMISSION_MONTH.exec(value.trim());
	return match ? value.trim() : null;
}

/** `2026-11` becomes the stored `month` date `2026-11-01`. */
export function submissionMonthDate(month: string): string {
	return `${month}-01`;
}

/**
 * Normalize a stored `month` date to `YYYY-MM`. mysql2 runs with
 * `dateStrings: true`, but tolerate a Date value from other readers.
 */
export function submissionMonthFromDate(value: unknown): string | null {
	if (value instanceof Date) {
		const year = value.getUTCFullYear();
		const month = value.getUTCMonth() + 1;
		if (!Number.isFinite(year) || !Number.isFinite(month)) return null;
		return `${year}-${String(month).padStart(2, '0')}`;
	}
	if (typeof value !== 'string') return null;
	const match = SUBMISSION_MONTH.exec(value.slice(0, 7));
	return match ? match[0] : null;
}

/** Round Payable Hours once, to the stored 4 decimal places. */
export function roundPayableHours(hours: number): number {
	if (!Number.isFinite(hours) || hours <= 0) return 0;
	return Math.round((hours + Number.EPSILON) * 10_000) / 10_000;
}

/** The canonical decimal string persisted for a Payable Hours total. */
export function formatPayableHours(hours: number): string {
	return roundPayableHours(hours).toFixed(4);
}

/** The next submitted version follows the highest recorded version. */
export function nextSubmissionVersion(latestVersion: number | null): number {
	const latest =
		latestVersion !== null &&
		Number.isFinite(latestVersion) &&
		latestVersion > 0
			? Math.floor(latestVersion)
			: 0;
	return latest + 1;
}

/**
 * Strict evidence decode used when submitting.
 *
 * The shared Logged Hours readers intentionally drop malformed members so a
 * report can still render. Submission cannot: a payload that exists but cannot
 * be read is an ambiguous work read and must block the submit with a named
 * problem. A missing/null/empty payload is a valid empty read.
 */
export type DailyEntriesAnalysis =
	| { ok: true; entries: TimesheetEvidenceEntry[] }
	| { ok: false; detail: string };

function parseHours(value: unknown): number | null {
	if (value === null || value === undefined || value === '') return 0;
	if (typeof value === 'number') {
		return Number.isFinite(value) && value >= 0 ? value : null;
	}
	if (typeof value === 'string') {
		const parsed = Number.parseFloat(value);
		return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
	}
	return null;
}

function analyzeArray(parsed: unknown): DailyEntriesAnalysis {
	if (!Array.isArray(parsed)) {
		return { ok: false, detail: 'Evidence payload is not an array.' };
	}
	const entries: TimesheetEvidenceEntry[] = [];
	for (const item of parsed) {
		if (!item || typeof item !== 'object') {
			return { ok: false, detail: 'Evidence entry is not an object.' };
		}
		const record = item as Record<string, unknown>;
		if (typeof record.date !== 'string') {
			return { ok: false, detail: 'Evidence entry has no recorded date.' };
		}
		const match = ENTRY_DAY.exec(record.date);
		if (!match) {
			return { ok: false, detail: 'Evidence entry has an invalid date.' };
		}
		const hours = parseHours(record.hours);
		if (hours === null) {
			return { ok: false, detail: 'Evidence entry has invalid hours.' };
		}
		if (hours > 0) entries.push({ date: match[1], hours });
	}
	return { ok: true, entries };
}

/** Decode one effective `daily_entries` payload without dropping ambiguity. */
export function analyzeDailyEntries(raw: unknown): DailyEntriesAnalysis {
	if (raw === null || raw === undefined) return { ok: true, entries: [] };
	if (typeof raw === 'string') {
		if (raw.trim() === '') return { ok: true, entries: [] };
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return { ok: false, detail: 'Evidence payload is not valid JSON.' };
		}
		if (parsed === null) return { ok: true, entries: [] };
		return analyzeArray(parsed);
	}
	return analyzeArray(raw);
}

/** Decode a stored snapshot. Returns null when the JSON cannot be trusted. */
export function parseEvidenceSnapshot(
	raw: unknown
): TimesheetEvidenceSnapshot | null {
	let parsed: unknown = raw;
	if (typeof raw === 'string') {
		try {
			parsed = JSON.parse(raw);
		} catch {
			return null;
		}
	}
	if (!parsed || typeof parsed !== 'object') return null;
	const value = parsed as Record<string, unknown>;
	if (value.source !== 'logged_activity_assignments.daily_entries') {
		return null;
	}
	const month = normalizeSubmissionMonth(value.month);
	const employeeId = Number(value.employee_id);
	const payableHours = Number(value.payable_hours);
	if (
		!month ||
		!Number.isSafeInteger(employeeId) ||
		employeeId <= 0 ||
		!Number.isFinite(payableHours) ||
		payableHours < 0 ||
		!Array.isArray(value.entries) ||
		!Array.isArray(value.assignments)
	) {
		return null;
	}
	return {
		source: 'logged_activity_assignments.daily_entries',
		employee_id: employeeId,
		month,
		payable_hours: String(value.payable_hours),
		entries: value.entries as TimesheetEvidenceEntry[],
		assignments: value.assignments as TimesheetEvidenceAssignment[],
		read_at: typeof value.read_at === 'string' ? value.read_at : '',
	};
}

/**
 * Build the snapshot from the assignments that contributed hours in the month.
 * Entries are merged and sorted so two assignments on one day stay visible as
 * two records, while the total sums every contribution once.
 */
export function buildTimesheetEvidence(input: {
	employeeId: number;
	month: string;
	readAt: string;
	assignments: TimesheetEvidenceAssignment[];
}): TimesheetEvidenceSnapshot {
	const assignments = input.assignments
		.map((assignment) => ({
			...assignment,
			entries: [...assignment.entries].sort(compareEntries),
		}))
		.filter((assignment) => assignment.entries.length > 0)
		.sort((a, b) => a.assignment_id.localeCompare(b.assignment_id));
	const entries = assignments
		.flatMap((assignment) => assignment.entries)
		.sort(compareEntries);
	const total = entries.reduce((sum, entry) => sum + entry.hours, 0);
	return {
		source: 'logged_activity_assignments.daily_entries',
		employee_id: input.employeeId,
		month: input.month,
		payable_hours: formatPayableHours(total),
		entries,
		assignments,
		read_at: input.readAt,
	};
}

function compareEntries(
	a: TimesheetEvidenceEntry,
	b: TimesheetEvidenceEntry
): number {
	return a.date === b.date
		? a.hours === b.hours
			? 0
			: a.hours - b.hours
		: a.date.localeCompare(b.date);
}

/** The client-facing projection of one stored submission. */
export function toSubmissionSummary(
	record: TimesheetSubmissionRecord
): TimesheetSubmissionSummary {
	return {
		id: record.id,
		month: record.month,
		version: record.version,
		status: record.status,
		payable_hours: Number(record.payable_hours),
		submitted_at: record.submitted_at,
		submitted_by: record.submitted_by,
		payroll_slip_id: record.payroll_slip_id,
	};
}

function isStatus(value: unknown): value is TimesheetSubmissionStatus {
	return (
		typeof value === 'string' &&
		(TIMESHEET_SUBMISSION_STATUSES as readonly string[]).includes(value)
	);
}

/** Map a raw database row; null when it is not a valid submission row. */
export function mapTimesheetSubmissionRow(
	row: Record<string, unknown>
): TimesheetSubmissionRecord | null {
	const id = Number(row.id);
	const employeeId = Number(row.employee_id);
	const version = Number(row.version);
	const submittedBy = Number(row.submitted_by);
	const month = submissionMonthFromDate(row.month);
	const hours = Number(row.payable_hours);
	const payrollSlipId =
		row.payroll_slip_id === null || row.payroll_slip_id === undefined
			? null
			: Number(row.payroll_slip_id);
	if (
		!Number.isSafeInteger(id) ||
		id <= 0 ||
		!Number.isSafeInteger(employeeId) ||
		employeeId <= 0 ||
		!Number.isSafeInteger(version) ||
		version <= 0 ||
		!Number.isSafeInteger(submittedBy) ||
		submittedBy <= 0 ||
		!month ||
		!Number.isFinite(hours) ||
		hours < 0 ||
		!isStatus(row.status)
	) {
		return null;
	}
	return {
		id,
		employee_id: employeeId,
		month,
		version,
		status: row.status,
		payable_hours: String(row.payable_hours),
		evidence: parseEvidenceSnapshot(row.evidence),
		submitted_by: submittedBy,
		submitted_at:
			typeof row.submitted_at === 'string'
				? row.submitted_at
				: row.submitted_at instanceof Date
					? row.submitted_at.toISOString().slice(0, 19).replace('T', ' ')
					: '',
		payroll_slip_id:
			payrollSlipId !== null && Number.isSafeInteger(payrollSlipId)
				? payrollSlipId
				: null,
		payrolled_at:
			typeof row.payrolled_at === 'string'
				? row.payrolled_at
				: row.payrolled_at instanceof Date
					? row.payrolled_at.toISOString().slice(0, 19).replace('T', ' ')
					: null,
	};
}
