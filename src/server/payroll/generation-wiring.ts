import type { PoolConnection } from 'mysql2/promise';
import {
	parseStoredPayrollAgreementTerms,
	type StoredPayrollAgreementTerms,
} from '@/lib/payroll-agreement';
import {
	loadPayrollRunRoster,
	resolveEmploymentDates,
	type PayrollRunMember,
	type PayrollRunRoster,
} from '@/lib/payroll-run-roster';
import { lockSalaryEmployees } from '@/lib/salary-profile-store';
import { selectPayrollCalculationSettings } from './calculation-settings';
import {
	generatePayrollDraft,
	PayrollDraftGenerationError,
	type PayrollDraftResult,
} from './draft-generation';
import type { ExplicitCalendarDateEvidence } from './payroll-period-factor';
import {
	previewPayrollCalculation,
	type PayrollPreviewResult,
} from './payroll-preview';
import {
	readPayrollStatutorySelection,
	type PayrollStatutorySelectionResolution,
} from './statutory-selection';

/**
 * Payroll Run generation wiring for the Frappe calculation (#501, ADR-0040,
 * ADR-0008, ADR-0009). This module is the activated half of the existing
 * generation transaction: the route and `payroll-calculator.js` still own
 * the Payroll Run row lock (`findPayrollRun ... FOR UPDATE`, then the sorted
 * per-Employee locks); this module runs inside that same caller transaction
 * on the same connection and never begins, commits, rolls back, or locks
 * out of order.
 *
 * Activation gate (per period): the server deployment setting
 * `PAYROLL_FRAPPE_START_MONTH` (strict `YYYY-MM`, no UI) names the one
 * explicit first open period that uses the new calculator. Unset, or a
 * period before it, is `missing` and the legacy calculator path runs
 * exactly as before — recording a `payroll_calculation_settings` row
 * alone never activates anything. A malformed configured value is a
 * named fail-closed blocker for every period. At or after the start
 * month the period also needs effective evidence: the single covering
 * `payroll_calculation_settings` row at the period start (raw rows on
 * the caller's connection into the pure
 * `selectPayrollCalculationSettings`). Missing/ambiguous/invalid/
 * unavailable settings — including an absent settings table — block
 * named for every candidate; an active period never falls back to
 * legacy pricing. Deployment must set the start month to a period
 * whose Payroll Run is still open at rollout, so no recorded legacy
 * period is repriced (recorded slips are skipped, never overwritten).
 *
 * No caller-selected company or Payroll Period overrides exist on any
 * write or preview path: the statutory selection is the stored,
 * reviewed `payroll_statutory_selections` evidence only. Without an
 * explicit company the resolver requires exactly one covering row, and
 * the Payroll Period comes from that stored row's inline
 * `{companyKey, startDate, endDate}` evidence — never derived, never
 * supplied by the request. Verified against the pinned bench (HRMS
 * 1b2d7e034e0de8e30a9e513541d7741710587ad5): `payroll_period.json`
 * declares company/start_date/end_date `reqd: 1` with no default, and
 * `payroll_period.py:validate` only checks range and per-company
 * overlap while `get_payroll_period` resolves by containment with no
 * fallback record, so no Apr–Mar window is ever derived here.
 *
 * Candidate set is the union of the legacy roster members and employees
 * with a reviewed Payroll Agreement covering the anchor (the later of the
 * period start and a valid employment start), filtered by the legacy
 * salary_type / pay-stream semantics. Employment-overlap eligibility is
 * preserved: roster members carry the roster's resolved issue, and
 * agreement-only employees outside the month are untouched. An employee in
 * neither set is untouched, and no agreement term is ever invented here —
 * the preview/draft readers name every missing piece.
 *
 * Per remaining candidate the composition is the statutory selection
 * (`readPayrollStatutorySelection`, joining/relieving evidence read from
 * the employee row) followed by `generatePayrollDraft` with the selection's
 * companyKey, incomeTax, and componentNames. Blocked selections, blocked
 * previews/mappings, and employment/settings blocks are skipped and named
 * per employee in the additive `blocked` summary field; an existing slip
 * is the named already-existing outcome (`skipped`, matching the legacy
 * roster duplicate semantics) and never overwrites. Unexpected errors
 * propagate so the caller's transaction rolls back exactly as today.
 *
 * `previewActivatedPayroll` is the shared read-only projection of the
 * same composition: same candidate discovery (without locks), same
 * stored selection, same `previewPayrollCalculation` the draft adapter
 * runs — it writes nothing and records no provenance or payroll use,
 * so an explicit preview works before activation for pre-rollout
 * comparison while the legacy default stays unchanged. An existing
 * slip blocks the projection exactly as generation skips it.
 */

export type PayrollGenerationBlockedEntry = Readonly<{
	employee_id: number | string;
	employee_code?: string;
	stage: string;
	code: string;
	message: string;
}>;

export type PayrollGenerationSummaryError = Readonly<{
	employee_id: number | string;
	name?: string | null;
	employee_code?: string;
	error: string;
	code?: string;
	stage?: string;
}>;

export type PayrollGenerationActivation =
	| Readonly<{ kind: 'missing' }>
	| Readonly<{ kind: 'found'; startMonth: string }>
	| Readonly<{
			kind: 'blocked';
			code:
				| 'payroll_activation_invalid'
				| 'payroll_activation_removed'
				| 'payroll_activation_unavailable'
				| 'payroll_settings_missing'
				| 'payroll_settings_ambiguous'
				| 'payroll_settings_invalid'
				| 'payroll_settings_unavailable';
			message: string;
	  }>;

/** One explicit `PAYROLL_FRAPPE_START_MONTH` deployment decision. */
export type PayrollFrappeStartMonth =
	| Readonly<{ state: 'unset' }>
	| Readonly<{ state: 'invalid'; value: string }>
	| Readonly<{ state: 'set'; month: string }>;

export type PayrollActivatedMonthlySummary = Readonly<{
	month: string;
	total: number;
	success: number;
	failed: number;
	skipped: number;
	errors: PayrollGenerationSummaryError[];
	blocked: PayrollGenerationBlockedEntry[];
}>;

export type PayrollActivatedBatchSummary = Readonly<{
	success: number;
	failed: number;
	skipped: number;
	errors: PayrollGenerationSummaryError[];
	blocked: PayrollGenerationBlockedEntry[];
}>;

export type PayrollActivatedSingleResult =
	| Readonly<{
			kind: 'created';
			slipId: number;
			employeeId: number;
			month: string;
	  }>
	| Readonly<{ kind: 'already_exists'; employeeId: number; month: string }>
	| Readonly<{
			kind: 'blocked';
			employeeId: number;
			blocked: readonly PayrollGenerationBlockedEntry[];
	  }>
	| Readonly<{ kind: 'not_candidate'; employeeId: number }>;

export type PayrollActivatedPreviewResult =
	| Readonly<{
			kind: 'calculated';
			employeeId: number;
			month: string;
			preview: Extract<PayrollPreviewResult, { kind: 'calculated' }>;
	  }>
	| Readonly<{
			kind: 'blocked';
			employeeId: number;
			month: string;
			blocked: readonly PayrollGenerationBlockedEntry[];
	  }>
	| Readonly<{ kind: 'not_candidate'; employeeId: number }>;

export type PayrollGenerationWiringOptions = Readonly<{
	/** Session actor recorded on provenance/durable-use evidence. */
	actorId?: number | null;
	/** Pre-resolved activation from the calculator gate. */
	activation?: PayrollGenerationActivation;
}>;

type GenerationDb = PoolConnection;

// ── period helpers ──────────────────────────────────────────────────────

const MONTH_PATTERN = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/;

function daysInMonth(year: number, month: number): number {
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][
		month - 1
	]!;
}

/** `YYYY-MM`, `YYYY-MM-01`, either slice, or a Date → period start day. */
export function payrollGenerationPeriodStart(month: unknown): string {
	const text =
		month instanceof Date
			? month.toISOString().slice(0, 10)
			: String(month ?? '')
					.trim()
					.slice(0, 10);
	const match = MONTH_PATTERN.exec(text);
	if (!match || (match[3] !== undefined && match[3] !== '01')) {
		throw new Error(
			`Invalid payroll month "${String(month)}" — expected YYYY-MM or YYYY-MM-01`
		);
	}
	const monthNumber = Number(match[2]);
	if (monthNumber < 1 || monthNumber > 12) {
		throw new Error(
			`Invalid payroll month "${String(month)}" — expected YYYY-MM or YYYY-MM-01`
		);
	}
	return `${match[1]}-${match[2]}-01`;
}

function periodOf(month: unknown): Readonly<{
	monthKey: string;
	start: string;
	end: string;
}> {
	const start = payrollGenerationPeriodStart(month);
	const year = Number(start.slice(0, 4));
	const monthNumber = Number(start.slice(5, 7));
	return {
		monthKey: start.slice(0, 7),
		start,
		end: `${start.slice(0, 7)}-${String(daysInMonth(year, monthNumber)).padStart(2, '0')}`,
	};
}

// ── row helpers (raw execute channel, like the roster loader) ───────────

function rowsOf(value: unknown): Array<Record<string, unknown>> {
	if (!Array.isArray(value)) {
		throw new Error('Payroll generation read returned a malformed result.');
	}
	return value.filter(
		(row): row is Record<string, unknown> =>
			typeof row === 'object' && row !== null && !Array.isArray(row)
	);
}

function storedDayText(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? ''
			: value.toISOString().slice(0, 10);
	}
	if (typeof value === 'string') return value.trim().slice(0, 10);
	if (typeof value === 'number' || typeof value === 'boolean') {
		return String(value).slice(0, 10);
	}
	return '';
}

function textOf(value: unknown): string | null {
	if (typeof value === 'string') {
		const trimmed = value.trim();
		return trimmed === '' ? null : trimmed;
	}
	if (typeof value === 'number' || typeof value === 'boolean') {
		return String(value);
	}
	return null;
}

function positiveInteger(value: unknown): number | null {
	const number = Number(value);
	return Number.isInteger(number) && number > 0 ? number : null;
}

function errorCode(error: unknown): unknown {
	if (!error || typeof error !== 'object') return undefined;
	return (error as Record<string, unknown>).code;
}

// ── activation gate ─────────────────────────────────────────────────────

const SETTINGS_READ_SQL = `
	SELECT id, version, effective_from, effective_to, payroll_based_on,
	       include_holidays_in_total_working_days,
	       consider_marked_attendance_on_holidays,
	       consider_unmarked_attendance_as,
	       daily_wages_fraction_for_half_day, rounding
	FROM payroll_calculation_settings
	ORDER BY effective_from ASC, version ASC, id ASC`;

const START_MONTH_PATTERN = /^(\d{4})-(\d{2})$/;

/**
 * Reads the one explicit deployment activation decision:
 * `PAYROLL_FRAPPE_START_MONTH`, strict `YYYY-MM`, no UI. Unset (or
 * blank) is `unset`; anything else malformed is `invalid` and fail-
 * closed — it is never guessed into a legacy period.
 */
export function resolvePayrollFrappeStartMonth(): PayrollFrappeStartMonth {
	const raw = process.env.PAYROLL_FRAPPE_START_MONTH;
	if (raw === undefined) return { state: 'unset' };
	const value = raw.trim();
	if (value === '') return { state: 'unset' };
	const match = START_MONTH_PATTERN.exec(value);
	const monthNumber = match ? Number(match[2]) : 0;
	if (!match || monthNumber < 1 || monthNumber > 12) {
		return { state: 'invalid', value };
	}
	return { state: 'set', month: value };
}

const EARLIEST_PROVENANCE_SQL = `
	SELECT MIN(month) AS earliest_month FROM payroll_slip_provenance`;

/**
 * Fallback protection for the legacy path: the earliest recorded
 * `payroll_slip_provenance.month` (provenance survives draft-slip
 * deletion). Returns a blocked activation when the period is at/after
 * that month but the env setting no longer activates it, so removing
 * or moving `PAYROLL_FRAPPE_START_MONTH` after rollout cannot silently
 * reprice an activated period legacy. An absent provenance table (a
 * pre-rollout deployment) counts as no recorded activation; any other
 * read failure fails closed. Returns null when legacy may proceed.
 * Only called on the would-be-missing path — never on the normal
 * at/after-start path.
 */
async function recordedActivationGuard(
	connection: GenerationDb,
	periodMonth: string
): Promise<PayrollGenerationActivation | null> {
	const unavailable: PayrollGenerationActivation = {
		kind: 'blocked',
		code: 'payroll_activation_unavailable',
		message:
			'Recorded activated payroll evidence could not be read, so legacy fallback cannot be proven safe for this period. Restore access to the payroll provenance evidence before generating payroll.',
	};
	let earliestText: string | null;
	try {
		const [result] = await connection.execute(EARLIEST_PROVENANCE_SQL, []);
		const [row] = rowsOf(result);
		earliestText = storedDayText(row?.earliest_month);
	} catch (error) {
		if (errorCode(error) === 'ER_NO_SUCH_TABLE') return null;
		console.error(
			'Payroll generation recorded-activation read failed',
			{ periodMonth },
			error instanceof Error ? error.name : 'Unknown error'
		);
		return unavailable;
	}
	if (earliestText === null) return null;
	const earliestMonth = earliestText.slice(0, 7);
	const earliestNumber = Number(earliestMonth.slice(5, 7));
	if (
		!START_MONTH_PATTERN.test(earliestMonth) ||
		earliestNumber < 1 ||
		earliestNumber > 12
	) {
		return unavailable;
	}
	if (periodMonth < earliestMonth) return null;
	return {
		kind: 'blocked',
		code: 'payroll_activation_removed',
		message: `Frappe payroll generation was already recorded from ${earliestMonth} onward, but PAYROLL_FRAPPE_START_MONTH no longer activates ${periodMonth}. Restore PAYROLL_FRAPPE_START_MONTH to ${earliestMonth} or an earlier YYYY-MM start month; legacy pricing is refused for this period.`,
	};
}

/**
 * Resolves the activation gate for a period on the caller's connection.
 * `missing` (legacy path) means no activation is configured for the
 * period: the env setting is unset or the period predates the start
 * month — the settings table is not even read, and the recorded-
 * activation guard proves no activated generation exists at/before
 * the period. At or after the start month, `found` additionally
 * requires the single covering validated
 * `payroll_calculation_settings` row at the period start; missing,
 * ambiguous, invalid, and unavailable settings (including an absent
 * table) are fail-closed named blockers, never a legacy fallback.
 */
export async function resolvePayrollGenerationActivation(
	connection: GenerationDb,
	month: unknown
): Promise<PayrollGenerationActivation> {
	const asOf = payrollGenerationPeriodStart(month);
	const periodMonth = asOf.slice(0, 7);
	const start = resolvePayrollFrappeStartMonth();
	if (start.state === 'invalid') {
		return {
			kind: 'blocked',
			code: 'payroll_activation_invalid',
			message: `PAYROLL_FRAPPE_START_MONTH "${start.value}" is not a valid YYYY-MM start month for the Frappe payroll calculation. Set it to the first open YYYY-MM payroll period, or unset it to keep the legacy calculation.`,
		};
	}
	if (start.state === 'unset' || periodMonth < start.month) {
		// Legacy would apply — unless activated generation was already
		// recorded at/before this period. Provenance rows survive slip
		// deletion, so removing/moving the env setting after rollout
		// cannot silently reprice an activated period with the legacy
		// calculator. Strictly historical periods (before the earliest
		// recorded provenance month) and locked runs (refused by the
		// route before this gate) are unchanged.
		return (
			(await recordedActivationGuard(connection, periodMonth)) ?? {
				kind: 'missing',
			}
		);
	}
	let rows: Array<Record<string, unknown>>;
	try {
		const [result] = await connection.execute(SETTINGS_READ_SQL, []);
		rows = rowsOf(result);
	} catch (error) {
		console.error(
			'Payroll generation activation read failed',
			{ asOf },
			error instanceof Error ? error.name : 'Unknown error'
		);
		return {
			kind: 'blocked',
			code: 'payroll_settings_unavailable',
			message: 'Payroll calculation settings could not be read.',
		};
	}

	try {
		for (const row of rows) {
			if (
				positiveInteger(row.id) === null ||
				positiveInteger(row.version) === null
			) {
				throw new Error(
					'Stored payroll calculation settings row is malformed.'
				);
			}
		}
	} catch {
		return {
			kind: 'blocked',
			code: 'payroll_settings_unavailable',
			message: 'Payroll calculation settings could not be read.',
		};
	}

	const resolution = selectPayrollCalculationSettings(
		rows.map((row) => ({
			id: Number(row.id),
			version: Number(row.version),
			effectiveFrom: storedDayText(row.effective_from),
			effectiveTo: storedDayText(row.effective_to),
			payrollBasedOn: row.payroll_based_on,
			includeHolidaysInTotalWorkingDays:
				row.include_holidays_in_total_working_days,
			considerMarkedAttendanceOnHolidays:
				row.consider_marked_attendance_on_holidays,
			considerUnmarkedAttendanceAs: row.consider_unmarked_attendance_as,
			dailyWagesFractionForHalfDay: row.daily_wages_fraction_for_half_day,
			rounding: row.rounding,
		})),
		asOf
	);
	switch (resolution.kind) {
		case 'found':
			return { kind: 'found', startMonth: start.month };
		case 'missing':
			return {
				kind: 'blocked',
				code: 'payroll_settings_missing',
				message: `No payroll calculation settings cover ${asOf}. Record explicit settings for the activated period, or move PAYROLL_FRAPPE_START_MONTH to a covered first open period.`,
			};
		case 'ambiguous':
			return {
				kind: 'blocked',
				code: 'payroll_settings_ambiguous',
				message: resolution.message,
			};
		case 'invalid':
			return {
				kind: 'blocked',
				code: 'payroll_settings_invalid',
				message: resolution.message,
			};
		case 'unavailable':
			return {
				kind: 'blocked',
				code: 'payroll_settings_unavailable',
				message: resolution.message,
			};
	}
}

// ── candidate discovery ─────────────────────────────────────────────────

const VALID_SALARY_TYPES = new Set([
	'monthly',
	'hourly',
	'daily',
	'contract',
	'lumpsum',
	'custom',
	'payroll',
]);

/** The legacy `generateMonthlyPayroll` salary_type/pay-stream filter. */
function matchesSalaryType(
	memberType: string | null,
	salaryType: string | null | undefined
): boolean {
	if (!salaryType || !VALID_SALARY_TYPES.has(salaryType)) return true;
	const type = memberType ? memberType.toLowerCase() : null;
	if (salaryType === 'contract') return type === 'contract';
	if (salaryType === 'payroll') return type !== 'contract';
	return type === salaryType || (type === null && salaryType === 'monthly');
}

export type PayrollGenerationCandidate = {
	employeeId: number;
	employeeCode: string | null;
	name: string | null;
	employmentIssue: string | null;
	salaryType: string | null;
};

export type PayrollGenerationCandidateDiscoveryInput = Readonly<{
	month: string;
	start: string;
	end: string;
	scopeIds: readonly number[] | null;
	salaryType?: string | null;
	/**
	 * Write paths take the existing sorted Employee locks (default).
	 * Read-only callers (preview, finalize membership) pass `false` and
	 * get the same population with no lock taken.
	 */
	lock?: boolean;
}>;

function parsedTerms(
	row: Record<string, unknown>
): StoredPayrollAgreementTerms | null {
	const raw = row.terms;
	if (raw === null || raw === undefined) return null;
	try {
		const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
		return parseStoredPayrollAgreementTerms(parsed);
	} catch {
		return null;
	}
}

function agreementSalaryType(
	terms: StoredPayrollAgreementTerms | null
): string | null {
	if (terms === null) return null;
	return terms.payStream === 'contract' ? 'contract' : terms.payBasis;
}

export async function discoverPayrollGenerationCandidates(
	connection: GenerationDb,
	input: PayrollGenerationCandidateDiscoveryInput
): Promise<PayrollGenerationCandidate[]> {
	// An empty scope (e.g. a batch whose every requested id was invalid)
	// has no candidates: return before any read so no `IN ()` is built.
	if (input.scopeIds !== null && input.scopeIds.length === 0) return [];
	// Roster first, under the existing locks on write paths: the
	// all-employee load locks every Employee ascending; a scoped load
	// locks exactly the requested Employees ascending before re-reading
	// them `FOR UPDATE` (mirroring `loadLockedEmployeeRoster` in
	// payroll-calculator.js). With `lock: false` the identical roster
	// and agreement population is read without taking any lock.
	let roster: PayrollRunRoster;
	if (input.lock === false) {
		roster =
			input.scopeIds === null
				? await loadPayrollRunRoster(connection, input.month)
				: await loadPayrollRunRoster(connection, input.month, {
						employeeIds: [...new Set(input.scopeIds)].sort((a, b) => a - b),
					});
	} else if (input.scopeIds === null) {
		roster = await loadPayrollRunRoster(connection, input.month, {
			forUpdate: true,
		});
	} else {
		const requested = [...new Set(input.scopeIds)].sort((a, b) => a - b);
		const locked = await lockSalaryEmployees(connection, requested);
		const lockedIds = locked.locks
			.map((lock) => lock.employee_id)
			.sort((a, b) => a - b);
		roster =
			lockedIds.length > 0
				? await loadPayrollRunRoster(connection, input.month, {
						employeeIds: lockedIds,
						forUpdate: true,
					})
				: { month: input.month, members: [], excluded: [] };
	}

	const candidates = new Map<number, PayrollGenerationCandidate>();
	const addRosterMember = (member: PayrollRunMember) => {
		candidates.set(member.employee_id, {
			employeeId: member.employee_id,
			employeeCode: member.employee_code,
			name: member.name,
			employmentIssue: member.issue,
			salaryType: member.salary_type,
		});
	};
	for (const member of roster.members) addRosterMember(member);

	// Agreement-only candidates: a reviewed (reviewed_by/at set, eligible,
	// terms recorded) Payroll Agreement covering the anchor for an
	// Employee whose employment overlaps the month. Employees outside the
	// month stay untouched; uncertain employment dates stay candidates and
	// block by name below.
	const scope =
		input.scopeIds === null
			? { sql: '', params: [] as number[] }
			: {
					sql: ` AND e.id IN (${input.scopeIds.map(() => '?').join(', ')})`,
					params: [...input.scopeIds],
				};
	const anchor = `GREATEST(?, COALESCE(DATE(e.joining_date), DATE(e.hire_date), ?))`;
	const [agreementResult] = await connection.execute(
		`SELECT e.id AS employee_pk, e.employee_id AS employee_code,
		        CONCAT_WS(' ', e.first_name, e.last_name) AS name,
		        e.employee_type, e.status,
		        e.joining_date, e.hire_date, e.exit_date, pa.terms AS terms
		   FROM payroll_agreements pa
		   JOIN employees e ON e.id = pa.employee_id AND e.isDelete = 0
		  WHERE pa.is_eligible = 1
		    AND pa.terms IS NOT NULL
		    AND pa.reviewed_by IS NOT NULL
		    AND pa.reviewed_at IS NOT NULL
		    AND pa.effective_from IS NOT NULL
		    AND pa.effective_from <= ${anchor}
		    AND (pa.effective_to IS NULL OR pa.effective_to >= ${anchor})${scope.sql}
		  ORDER BY e.id ASC`,
		[input.start, input.start, input.start, input.start, ...scope.params]
	);
	for (const row of rowsOf(agreementResult)) {
		const employeeId = positiveInteger(row.employee_pk);
		if (employeeId === null) continue;
		const dates = resolveEmploymentDates(
			{
				status: textOf(row.status),
				joining_date: storedDayText(row.joining_date),
				hire_date: storedDayText(row.hire_date),
				exit_date: storedDayText(row.exit_date),
			},
			input.start,
			input.end
		);
		if (dates.outside) continue;
		const derived = agreementSalaryType(parsedTerms(row));
		const existing = candidates.get(employeeId);
		if (existing) {
			// Roster membership wins for identity/issue; the agreement only
			// supplies a salary type when the legacy profile has none.
			existing.salaryType = existing.salaryType ?? derived;
			continue;
		}
		candidates.set(employeeId, {
			employeeId,
			employeeCode: textOf(row.employee_code),
			name: textOf(row.name),
			employmentIssue: dates.issue,
			salaryType: derived,
		});
	}

	return [...candidates.values()]
		.filter((candidate) =>
			matchesSalaryType(candidate.salaryType, input.salaryType)
		)
		.sort((a, b) => a.employeeId - b.employeeId);
}

// ── per-candidate processing ────────────────────────────────────────────

function explicitDay(value: unknown): ExplicitCalendarDateEvidence {
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? { state: 'unavailable' }
			: { state: 'explicit', date: value.toISOString().slice(0, 10) };
	}
	const text = storedDayText(value);
	if (text === null || text === '') return { state: 'explicit_none' };
	// An invalid calendar text passes through as explicit evidence so the
	// period factor names it (invalid-joining-date) instead of guessing.
	return { state: 'explicit', date: text };
}

async function readJoiningRelievingEvidence(
	connection: GenerationDb,
	employeeId: number
): Promise<
	Readonly<{
		joiningDate: ExplicitCalendarDateEvidence;
		relievingDate: ExplicitCalendarDateEvidence;
	}>
> {
	try {
		const [result] = await connection.execute(
			`SELECT joining_date, hire_date, exit_date
			   FROM employees
			  WHERE id = ? AND isDelete = 0
			  LIMIT 1`,
			[employeeId]
		);
		const [row] = rowsOf(result);
		if (!row) {
			return {
				joiningDate: { state: 'unavailable' },
				relievingDate: { state: 'unavailable' },
			};
		}
		// Employment start follows the Accent roster rule: joining_date
		// wins, hire_date is only the fallback for a missing joining date.
		const employmentStart = row.joining_date ?? row.hire_date ?? null;
		return {
			joiningDate: explicitDay(employmentStart),
			relievingDate: explicitDay(row.exit_date ?? null),
		};
	} catch {
		return {
			joiningDate: { state: 'unavailable' },
			relievingDate: { state: 'unavailable' },
		};
	}
}

function candidateLabel(candidate: PayrollGenerationCandidate): string {
	return candidate.name && candidate.employeeCode
		? `${candidate.name} (${candidate.employeeCode})`
		: `Employee ${candidate.employeeId}`;
}

function employmentIssueMessage(
	candidate: PayrollGenerationCandidate,
	issue: string
): string {
	const who = candidateLabel(candidate);
	switch (issue) {
		case 'employment_dates_missing':
			return `${who} cannot be paid: employment dates are missing. Resolve the employment dates before generating payroll.`;
		case 'employment_dates_invalid':
			return `${who} cannot be paid: employment dates are invalid. Correct the employment dates before generating payroll.`;
		case 'work_outside_employment':
			return `${who} cannot be paid: work is recorded outside their employment dates.`;
		default:
			return `${who} cannot be paid: ${issue}.`;
	}
}

function candidateBase(candidate: PayrollGenerationCandidate) {
	return {
		employee_id: candidate.employeeId,
		...(candidate.employeeCode
			? { employee_code: candidate.employeeCode }
			: {}),
	};
}

/** Existing slips for these candidates: never repriced, never overwritten. */
async function findExistingSlipIds(
	connection: GenerationDb,
	monthKey: string,
	employeeIds: readonly number[]
): Promise<Set<number>> {
	const existing = new Set<number>();
	if (employeeIds.length === 0) return existing;
	const [slipResult] = await connection.execute(
		`SELECT employee_id FROM payroll_slips
		  WHERE month = ? AND employee_id IN (${employeeIds.map(() => '?').join(', ')})`,
		[`${monthKey}-01`, ...employeeIds]
	);
	for (const row of rowsOf(slipResult)) {
		const employeeId = positiveInteger(row.employee_id);
		if (employeeId !== null) existing.add(employeeId);
	}
	return existing;
}

type StoredSelectionOutcome =
	| Readonly<{
			kind: 'ready';
			selection: Extract<
				PayrollStatutorySelectionResolution,
				{ kind: 'ready' }
			>;
	  }>
	| Readonly<{
			kind: 'blocked';
			blocked: readonly PayrollGenerationBlockedEntry[];
	  }>;

/**
 * The one stored-evidence statutory selection shared by generation and
 * preview: joining/relieving read from the employee row, no caller
 * company key, and no caller Payroll Period — the resolver uses the
 * covering selection row's persisted inline period.
 */
async function loadStoredSelection(
	connection: GenerationDb,
	candidate: PayrollGenerationCandidate,
	monthKey: string
): Promise<StoredSelectionOutcome> {
	const evidence = await readJoiningRelievingEvidence(
		connection,
		candidate.employeeId
	);
	const selection: PayrollStatutorySelectionResolution =
		await readPayrollStatutorySelection(connection, {
			month: monthKey,
			joiningDate: evidence.joiningDate,
			relievingDate: evidence.relievingDate,
		});
	if (selection.kind === 'blocked') {
		return {
			kind: 'blocked',
			blocked: selection.blockers.map((blocker) => ({
				...candidateBase(candidate),
				stage: 'statutory-selection',
				code: blocker.code,
				message: blocker.message,
			})),
		};
	}
	return { kind: 'ready', selection };
}

type ProcessOutcome = {
	created: Map<number, number>;
	blocked: PayrollGenerationBlockedEntry[];
	errors: PayrollGenerationSummaryError[];
	failed: number;
	skipped: number;
	failedIds: Set<number>;
	skippedIds: Set<number>;
};

async function processCandidates(
	connection: GenerationDb,
	input: Readonly<{
		monthKey: string;
		periodStart: string;
		candidates: readonly PayrollGenerationCandidate[];
		activation: Exclude<PayrollGenerationActivation, { kind: 'missing' }>;
		options: PayrollGenerationWiringOptions;
	}>
): Promise<ProcessOutcome> {
	const outcome: ProcessOutcome = {
		created: new Map(),
		blocked: [],
		errors: [],
		failed: 0,
		skipped: 0,
		failedIds: new Set(),
		skippedIds: new Set(),
	};

	// Existing slips are never repriced: checked before any pricing stage,
	// exactly as the legacy monthly/batch generators check duplicates.
	const existingSet = await findExistingSlipIds(
		connection,
		input.monthKey,
		input.candidates.map((candidate) => candidate.employeeId)
	);

	for (const candidate of input.candidates) {
		const base = candidateBase(candidate);
		const block = (stage: string, code: string, message: string) => {
			outcome.failed++;
			outcome.failedIds.add(candidate.employeeId);
			outcome.blocked.push({ ...base, stage, code, message });
			outcome.errors.push({
				employee_id: candidate.employeeId,
				name: candidate.name,
				...(candidate.employeeCode
					? { employee_code: candidate.employeeCode }
					: {}),
				error: message,
				code,
				stage,
			});
		};
		const alreadyExists = () => {
			outcome.skipped++;
			outcome.skippedIds.add(candidate.employeeId);
			outcome.blocked.push({
				...base,
				stage: 'existing-slip',
				code: 'slip_already_exists',
				message: `Payroll slip already exists for employee ${candidate.employeeId} for month ${input.monthKey}.`,
			});
		};

		if (existingSet.has(candidate.employeeId)) {
			alreadyExists();
			continue;
		}
		if (candidate.employmentIssue !== null) {
			block(
				'eligibility',
				candidate.employmentIssue,
				employmentIssueMessage(candidate, candidate.employmentIssue)
			);
			continue;
		}
		if (input.activation.kind === 'blocked') {
			block(
				'calculation-settings',
				input.activation.code,
				input.activation.message
			);
			continue;
		}

		const loaded = await loadStoredSelection(
			connection,
			candidate,
			input.monthKey
		);
		if (loaded.kind === 'blocked') {
			outcome.failed++;
			outcome.failedIds.add(candidate.employeeId);
			outcome.blocked.push(...loaded.blocked);
			const first = loaded.blocked[0];
			if (first) {
				outcome.errors.push({
					employee_id: candidate.employeeId,
					name: candidate.name,
					...(candidate.employeeCode
						? { employee_code: candidate.employeeCode }
						: {}),
					error: first.message,
					code: first.code,
					stage: 'statutory-selection',
				});
			}
			continue;
		}
		const selection = loaded.selection;

		let draft: PayrollDraftResult;
		try {
			draft = await generatePayrollDraft(connection, {
				employeeId: candidate.employeeId,
				month: input.monthKey,
				companyKey: selection.companyKey,
				incomeTax: selection.incomeTax,
				componentNames: selection.componentNames,
				recordedBy: input.options.actorId ?? null,
			});
		} catch (error) {
			const isDuplicate =
				(error instanceof PayrollDraftGenerationError &&
					error.code === 'duplicate_payroll_slip') ||
				errorCode(error) === 'duplicate_payroll_slip';
			if (isDuplicate) {
				alreadyExists();
				continue;
			}
			// Unexpected DB/engine failures roll the caller transaction
			// back, exactly as a failed legacy write does today.
			throw error;
		}
		if (draft.kind === 'blocked') {
			outcome.failed++;
			outcome.failedIds.add(candidate.employeeId);
			for (const blocker of draft.blockers) {
				outcome.blocked.push({
					...base,
					stage: blocker.stage,
					code: blocker.code,
					message: blocker.message,
				});
			}
			const first = draft.blockers[0];
			if (first) {
				outcome.errors.push({
					employee_id: candidate.employeeId,
					name: candidate.name,
					...(candidate.employeeCode
						? { employee_code: candidate.employeeCode }
						: {}),
					error: first.message,
					code: first.code,
					stage: first.stage,
				});
			}
			continue;
		}
		outcome.created.set(candidate.employeeId, draft.slipId);
	}

	return outcome;
}

async function activationOrThrow(
	connection: GenerationDb,
	month: unknown,
	options: PayrollGenerationWiringOptions
): Promise<Exclude<PayrollGenerationActivation, { kind: 'missing' }>> {
	const activation =
		options.activation ??
		(await resolvePayrollGenerationActivation(connection, month));
	if (activation.kind === 'missing') {
		throw new Error(
			'Payroll generation activation is missing for this period (PAYROLL_FRAPPE_START_MONTH is unset or starts later); the legacy calculator path applies.'
		);
	}
	return activation;
}

// ── entry points (called by payroll-calculator inside the run lock) ─────

export async function generateActivatedMonthlyPayroll(
	connection: GenerationDb,
	month: unknown,
	salaryType: string | null,
	options: PayrollGenerationWiringOptions = {}
): Promise<PayrollActivatedMonthlySummary> {
	const period = periodOf(month);
	const activation = await activationOrThrow(connection, month, options);
	const candidates = await discoverPayrollGenerationCandidates(connection, {
		month: `${period.monthKey}-01`,
		start: period.start,
		end: period.end,
		scopeIds: null,
		salaryType,
	});
	const outcome = await processCandidates(connection, {
		monthKey: period.monthKey,
		periodStart: period.start,
		candidates,
		activation,
		options,
	});
	return {
		month: `${period.monthKey}-01`,
		total: candidates.length,
		success: outcome.created.size,
		failed: outcome.failed,
		skipped: outcome.skipped,
		errors: outcome.errors,
		blocked: outcome.blocked,
	};
}

export async function generateActivatedPayrollBatch(
	connection: GenerationDb,
	employeeIds: readonly unknown[],
	month: unknown,
	options: PayrollGenerationWiringOptions = {}
): Promise<PayrollActivatedBatchSummary> {
	const period = periodOf(month);
	const activation = await activationOrThrow(connection, month, options);

	const invalidEntries: Array<number | string> = [];
	const validIds: number[] = [];
	const seen = new Set<number>();
	for (const value of employeeIds) {
		const id = positiveInteger(value);
		if (id === null) {
			invalidEntries.push(
				typeof value === 'number' || typeof value === 'string'
					? value
					: String(value ?? '')
			);
			continue;
		}
		if (!seen.has(id)) {
			seen.add(id);
			validIds.push(id);
		}
	}

	const candidates = await discoverPayrollGenerationCandidates(connection, {
		month: `${period.monthKey}-01`,
		start: period.start,
		end: period.end,
		scopeIds: validIds,
		salaryType: null,
	});
	const outcome = await processCandidates(connection, {
		monthKey: period.monthKey,
		periodStart: period.start,
		candidates,
		activation,
		options,
	});

	const errors = [...outcome.errors];
	const blocked = [...outcome.blocked];
	let failed = outcome.failed;
	const candidateIds = new Set(candidates.map((c) => c.employeeId));
	for (const id of validIds) {
		if (candidateIds.has(id)) continue;
		const message = `Employee ${id} is not on the ${period.monthKey}-01 payroll roster and has no reviewed Payroll Agreement covering it, so no Payroll Slip can be generated.`;
		failed++;
		blocked.push({
			employee_id: id,
			stage: 'eligibility',
			code: 'payroll_member_not_found',
			message,
		});
		errors.push({
			employee_id: id,
			error: message,
			code: 'payroll_member_not_found',
			stage: 'eligibility',
		});
	}
	for (const value of invalidEntries) {
		const message = `Employee ${String(value)} is not on the ${period.monthKey}-01 payroll roster, so no Payroll Slip can be generated.`;
		failed++;
		blocked.push({
			employee_id: value,
			stage: 'eligibility',
			code: 'payroll_member_not_found',
			message,
		});
		errors.push({
			employee_id: value,
			error: message,
			code: 'payroll_member_not_found',
			stage: 'eligibility',
		});
	}

	return {
		success: outcome.created.size,
		failed,
		skipped: outcome.skipped,
		errors,
		blocked,
	};
}

export async function generateActivatedPayrollSlip(
	connection: GenerationDb,
	employeeId: number,
	month: unknown,
	options: PayrollGenerationWiringOptions = {}
): Promise<PayrollActivatedSingleResult> {
	const period = periodOf(month);
	const activation = await activationOrThrow(connection, month, options);
	const candidates = await discoverPayrollGenerationCandidates(connection, {
		month: `${period.monthKey}-01`,
		start: period.start,
		end: period.end,
		scopeIds: [employeeId],
		salaryType: null,
	});
	if (!candidates.some((candidate) => candidate.employeeId === employeeId)) {
		return { kind: 'not_candidate', employeeId };
	}
	const outcome = await processCandidates(connection, {
		monthKey: period.monthKey,
		periodStart: period.start,
		candidates,
		activation,
		options,
	});
	const slipId = outcome.created.get(employeeId);
	if (slipId !== undefined) {
		return {
			kind: 'created',
			slipId,
			employeeId,
			month: `${period.monthKey}-01`,
		};
	}
	if (outcome.skippedIds.has(employeeId)) {
		return {
			kind: 'already_exists',
			employeeId,
			month: `${period.monthKey}-01`,
		};
	}
	return {
		kind: 'blocked',
		employeeId,
		blocked: outcome.blocked.filter(
			(entry) => entry.employee_id === employeeId
		),
	};
}

// ── shared read-only preview (same stored evidence as generation) ───────

/**
 * Read-only projection of activated generation for one Employee: the
 * same candidate discovery (without locks), the same stored statutory
 * selection, and the same `previewPayrollCalculation` the draft adapter
 * runs. Writes nothing, locks nothing, and records no provenance or
 * payroll use. An explicit preview works before activation (unset
 * start month) for pre-rollout comparison; a blocked activation
 * (malformed start month, or active-period settings evidence that is
 * missing/ambiguous/invalid/unavailable) blocks the projection by
 * name. An existing slip blocks it exactly as generation skips it.
 */
export async function previewActivatedPayroll(
	connection: GenerationDb,
	employeeId: number,
	month: unknown,
	options: PayrollGenerationWiringOptions = {}
): Promise<PayrollActivatedPreviewResult> {
	const period = periodOf(month);
	const monthStart = `${period.monthKey}-01`;
	const activation =
		options.activation ??
		(await resolvePayrollGenerationActivation(connection, month));
	const candidates = await discoverPayrollGenerationCandidates(connection, {
		month: monthStart,
		start: period.start,
		end: period.end,
		scopeIds: [employeeId],
		salaryType: null,
		lock: false,
	});
	const candidate = candidates.find((entry) => entry.employeeId === employeeId);
	if (!candidate) {
		return { kind: 'not_candidate', employeeId };
	}
	const blocked = (
		entries: readonly PayrollGenerationBlockedEntry[]
	): PayrollActivatedPreviewResult => ({
		kind: 'blocked',
		employeeId,
		month: monthStart,
		blocked: entries,
	});
	const base = candidateBase(candidate);

	const existing = await findExistingSlipIds(connection, period.monthKey, [
		employeeId,
	]);
	if (existing.has(employeeId)) {
		return blocked([
			{
				...base,
				stage: 'existing-slip',
				code: 'slip_already_exists',
				message: `Payroll slip already exists for employee ${employeeId} for month ${period.monthKey}.`,
			},
		]);
	}
	if (candidate.employmentIssue !== null) {
		return blocked([
			{
				...base,
				stage: 'eligibility',
				code: candidate.employmentIssue,
				message: employmentIssueMessage(candidate, candidate.employmentIssue),
			},
		]);
	}
	if (activation.kind === 'blocked') {
		return blocked([
			{
				...base,
				stage: 'calculation-settings',
				code: activation.code,
				message: activation.message,
			},
		]);
	}

	const loaded = await loadStoredSelection(
		connection,
		candidate,
		period.monthKey
	);
	if (loaded.kind === 'blocked') {
		return blocked(loaded.blocked);
	}
	const preview = await previewPayrollCalculation(connection, {
		employeeId,
		month: period.monthKey,
		companyKey: loaded.selection.companyKey,
		incomeTax: loaded.selection.incomeTax,
		componentNames: loaded.selection.componentNames,
	});
	if (preview.kind === 'blocked') {
		return blocked(
			preview.blockers.map((blocker) => ({
				...base,
				stage: blocker.stage,
				code: blocker.code,
				message: blocker.message,
			}))
		);
	}
	return {
		kind: 'calculated',
		employeeId,
		month: monthStart,
		preview,
	};
}
