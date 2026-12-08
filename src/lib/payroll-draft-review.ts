import type { Decimal } from 'decimal.js';
import type { PoolConnection } from 'mysql2/promise';
import { R, toNumber } from '@/lib/money';
import {
	payrollPeriod,
	findPayrollRun,
} from '@/app/api/payroll/_lib/payroll-run';
import {
	PAYROLL_AUDIT_ACTION,
	PAYROLL_AUDIT_ENTITY,
	recordPayrollAudit,
} from '@/app/api/payroll/_lib/payroll-audit';
import { loadPayrollRunRoster } from '@/lib/payroll-run-roster';
import { lockPayrollCutover } from '@/lib/payroll-cutover';
import { readSlipSalaryContexts } from '@/lib/payroll-slip-salary';
import {
	lockSalaryEmployees,
	recordSalaryAgreementUse,
} from '@/lib/salary-profile-store';
import { payTermsOf } from '@/lib/salary-pay-terms';
import { monthlyProration } from '@/utils/payroll-calculation';
import {
	PayrollGenerationError,
	batchGetAttendance,
	batchGetLoggedHours,
	buildSlipPricingUpdate,
	calculateEmployeePayroll,
	payrollGenerationRefusal,
} from '@/utils/payroll-calculator';
import { loadMonthTimesheetSubmissions } from '@/server/timesheet-submission/store';
import type { TimesheetSubmissionRecord } from '@/lib/timesheet-submission';
import {
	SLIP_LINE_COMPONENTS,
	recomputeSlipTotals,
} from '@/lib/payroll-slip-lines';
import {
	additionalSalaryReviewReasons,
	additionalSalaryTotals,
} from '@/lib/payroll-corrections';
import {
	loadAdditionalSalaryEligibility,
	loadAdditionalSalaryLinesForMonth,
	loadAdditionalSalaryLinesForSlip,
	syncDraftAdditionalSalaries,
} from '@/server/payroll-corrections/apply';
import {
	comparePricedFrom,
	parsePricedFrom,
	pricedFromFromSources,
	type PricedFrom,
	type StaleReason,
} from '@/lib/payroll-slip-provenance';

/**
 * Draft Payroll Slip review, edit, and recalculation (#493, ADR-0039).
 *
 * A draft is the Payroll Slip of a month whose Payroll Run is not locked. This
 * module owns the two deliberate corrections a payroll reviewer may make to it:
 *
 *   - edit one stored earning or deduction line, or
 *   - recalculate the whole draft from the current agreed terms and submitted
 *     Timesheet.
 *
 * Both require a reason and write a required `payroll_audit_logs` entry in the
 * same transaction as the slip update, so a disputed figure keeps its before
 * and after amounts, performer, reason, and time. Neither command writes to
 * `employee_timesheet_submissions`, `employee_attendance`, or
 * `employee_salary_profile`: the source rows are read, never mutated.
 *
 * Staleness is evidence-driven. Generation records `priced_from` (the selected
 * agreement, submitted Timesheet version, employment window, and monthly
 * proration evidence). `loadDraftReview` re-reads today's sources once for the
 * month and compares per slip, so one Employee's source change flags only that
 * Employee's draft. A stale draft refuses a line edit (the reviewer must
 * recalculate first); recalculation replaces the snapshot and clears it.
 */

type Db = PoolConnection;
type Row = Record<string, unknown>;

/** mysql2 DECIMAL columns arrive as strings; money owns the conversion. */
const decimalValue = (value: unknown): Decimal.Value =>
	(value ?? 0) as Decimal.Value;

const rowsOf = (result: unknown): Row[] => {
	if (Array.isArray(result)) {
		if (Array.isArray(result[0])) return result[0] as Row[];
		return result as Row[];
	}
	return [];
};

const positiveInteger = (value: unknown): number | null => {
	const number = Number(value);
	return Number.isSafeInteger(number) && number > 0 ? number : null;
};

const text = (value: unknown): string | null =>
	value === null || value === undefined || value === '' ? null : String(value);

export type DraftReviewReason = StaleReason;

export interface DraftReviewSlip {
	slip_id: number;
	employee_id: number;
	employee_code: string | null;
	name: string | null;
	pay_basis: 'monthly' | 'hourly' | null;
	stale: boolean;
	reasons: DraftReviewReason[];
}

export interface DraftReview {
	slip_count: number;
	stale_count: number;
	slips: DraftReviewSlip[];
}

type AttendanceByEmployee = Map<number, Row>;

const emptyReview = (): DraftReview => ({
	slip_count: 0,
	stale_count: 0,
	slips: [],
});

/**
 * Re-read the month's current pay sources once and compare them against each
 * draft's recorded provenance.
 *
 * `slips` are the month's Payroll Slip rows; only rows that carry `priced_from`
 * can be proven stale. A slip generated before provenance existed is left
 * reviewable rather than guessed at.
 */
export async function loadDraftReview(
	db: Db,
	month: string,
	slips: readonly Row[],
	options: { roster?: unknown } = {}
): Promise<DraftReview> {
	const period = payrollPeriod(month);
	if (!period) return emptyReview();

	const priced = slips
		.map((slip) => ({ slip, recorded: parsePricedFrom(slip.priced_from) }))
		.filter(
			(entry): entry is { slip: Row; recorded: PricedFrom } =>
				entry.recorded !== null
		);
	if (priced.length === 0) return emptyReview();

	const employeeIds = [
		...new Set(
			priced
				.map((entry) => positiveInteger(entry.slip.employee_id))
				.filter((id): id is number => id !== null)
		),
	];
	const roster =
		options.roster ??
		(await loadPayrollRunRoster(db, period.month, {
			employeeIds,
		}));
	const members = new Map<number, Row>();
	const rosterMembers =
		roster && typeof roster === 'object' && 'members' in roster
			? roster.members
			: null;
	if (Array.isArray(rosterMembers)) {
		for (const member of rosterMembers) {
			if (!member || typeof member !== 'object') continue;
			const id = positiveInteger((member as Row).employee_id);
			if (id !== null) members.set(id, member as Row);
		}
	}

	const wantsTimesheet = priced.some(
		(entry) => entry.recorded.pay_basis === 'hourly'
	);
	const submissions: TimesheetSubmissionRecord[] = wantsTimesheet
		? await loadMonthTimesheetSubmissions(period.month, { db })
		: [];
	const submissionByEmployee = new Map(
		submissions.map((submission) => [
			Number(submission.employee_id),
			submission,
		])
	);

	const monthlyEmployeeIds = [
		...new Set(
			priced
				.filter((entry) => entry.recorded.pay_basis === 'monthly')
				.map((entry) => Number(entry.slip.employee_id))
				.filter((id) => Number.isSafeInteger(id) && id > 0)
		),
	];
	const attendanceByEmployee: AttendanceByEmployee =
		monthlyEmployeeIds.length > 0
			? await batchGetAttendance(db, monthlyEmployeeIds, period.month)
			: new Map();
	// Legacy (pre-agreed-terms) pay is CTC × Logged Hours, so a work-log
	// change is pay-relevant for exactly those drafts.
	const legacyEmployeeIds = [
		...new Set(
			priced
				.filter((entry) => entry.recorded.pay_basis === null)
				.map((entry) => Number(entry.slip.employee_id))
				.filter((id) => Number.isSafeInteger(id) && id > 0)
		),
	];
	const loggedHoursByEmployee =
		legacyEmployeeIds.length > 0
			? await batchGetLoggedHours(db, legacyEmployeeIds, period.month)
			: new Map<number, number>();
	const additionalSalaryLines = await loadAdditionalSalaryLinesForMonth(
		db,
		employeeIds,
		period.month
	);
	const hasAdditionalSalaryLines = [...additionalSalaryLines.values()].some(
		(lines) => lines.length > 0
	);
	const additionalSalaryEligibility = hasAdditionalSalaryLines
		? await loadAdditionalSalaryEligibility(db, employeeIds, period.month)
		: new Map();

	const reviewed = priced.map(({ slip, recorded }) => {
		const employeeId = Number(slip.employee_id);
		const member = members.get(employeeId) ?? null;
		const reasons: DraftReviewReason[] = [];

		if (!member) {
			reasons.push({
				code: 'employee_no_longer_eligible',
				label:
					'The Employee no longer has a covering salary agreement for the month',
				detail:
					'Recalculate after restoring a covering Salary Profile, or remove the draft.',
			});
		} else {
			const terms = payTermsOf(member.salary_profile as Row);
			const submission = submissionByEmployee.get(employeeId) ?? null;
			const attendance = attendanceByEmployee.get(employeeId) ?? null;
			const proration =
				attendance && terms.pay_basis === 'monthly'
					? monthlyProration({
							month: period.month,
							holidayDates: (
								(attendance.holidayList as Row[] | undefined) ?? []
							).map((holiday) => holiday.date as string),
							employmentStart:
								(member.employment_start as string | null) ?? null,
							employmentEnd: (member.employment_end as string | null) ?? null,
							unpaidLeave: (attendance.unpaidLeave as Row[]) ?? [],
						} as never)
					: null;
			const profile = (member.salary_profile ?? {}) as Row;
			const current = pricedFromFromSources({
				payBasis: terms.pay_basis,
				salary: {
					agreement_id: member.profile_id,
					agreement_source: member.profile_source,
					effective_from: profile.effective_from,
					pay_basis: terms.pay_basis,
					agreed_monthly_gross: terms.agreed_monthly_gross,
					agreed_hourly_wage: terms.agreed_hourly_wage,
				},
				employment: {
					start: member.employment_start,
					end: member.employment_end,
				},
				timesheet:
					terms.pay_basis === 'hourly' && submission
						? {
								submission_id: submission.id,
								version: submission.version,
								status: submission.status,
								payable_hours: submission.payable_hours,
							}
						: null,
				proration,
				attendance,
				loggedHours:
					recorded.pay_basis === null
						? (loggedHoursByEmployee.get(employeeId) ?? 0)
						: undefined,
			});
			reasons.push(...comparePricedFrom(recorded, current));
		}
		reasons.push(
			...additionalSalaryReviewReasons(
				recorded,
				additionalSalaryLines.get(employeeId) ?? [],
				{
					slipId: Number(slip.id),
					employeeEligible:
						additionalSalaryEligibility.get(employeeId)?.eligible ??
						true,
				}
			)
		);

		return {
			slip_id: Number(slip.id),
			employee_id: employeeId,
			employee_code: text(slip.employee_code) ?? text(member?.employee_code),
			name: text(slip.name) ?? text(member?.name),
			pay_basis: recorded.pay_basis,
			stale: reasons.length > 0,
			reasons,
		};
	});

	reviewed.sort(
		(left, right) =>
			Number(left.employee_id) - Number(right.employee_id) ||
			Number(left.slip_id) - Number(right.slip_id)
	);

	return {
		slip_count: reviewed.length,
		stale_count: reviewed.filter((entry) => entry.stale).length,
		slips: reviewed,
	};
}

export interface DraftRecordedWork {
	submission_id: number;
	version: number | null;
	status: string | null;
	payable_hours: string | null;
	submitted_at: string | null;
	payroll_slip_id: number | null;
	evidence: unknown;
}

const recordedWorkOf = (row: Row | null): DraftRecordedWork | null => {
	if (!row) return null;
	let evidence: unknown = null;
	if (typeof row.evidence === 'string' && row.evidence !== '') {
		try {
			evidence = JSON.parse(row.evidence);
		} catch {
			evidence = null;
		}
	}
	return {
		submission_id: Number(row.id),
		version: row.version === null ? null : Number(row.version),
		status: text(row.status),
		payable_hours:
			row.payable_hours === null ? null : String(row.payable_hours),
		submitted_at: text(row.submitted_at),
		payroll_slip_id:
			row.payroll_slip_id === null ? null : Number(row.payroll_slip_id),
		evidence,
	};
};

/** Read one draft with everything the review screen shows. */
export async function readDraftSlipDetail(db: Db, slipId: number) {
	const [result] = await Promise.all([
		db.execute(
			`SELECT ps.*,
              CONCAT(e.first_name, ' ', e.last_name) AS employee_name,
              e.employee_id AS employee_code,
              e.department,
              e.designation,
              e.joining_date
         FROM payroll_slips ps
         JOIN employees e ON e.id = ps.employee_id
        WHERE ps.id = ?
        LIMIT 1`,
			[slipId]
		),
	]);
	const slip = rowsOf(result)[0] ?? null;
	if (!slip) return null;

	const period = payrollPeriod(slip.month);
	const [run, contexts, additionalSalaries] = await Promise.all([
		period ? findPayrollRun(db as never, period) : null,
		readSlipSalaryContexts(db, [
			{
				id: slip.id as number,
				employee_id: slip.employee_id as number,
				month: slip.month as string,
				joining_date: slip.joining_date as string | null | undefined,
				salary_profile_id: slip.salary_profile_id as number | null | undefined,
				salary_profile_source: slip.salary_profile_source as string | null,
				salary_type: slip.salary_type as string | null,
			},
		]),
		loadAdditionalSalaryLinesForSlip(db, slip),
	]);

	let recordedWork: DraftRecordedWork | null = null;
	const submissionId = positiveInteger(slip.timesheet_submission_id);
	if (submissionId !== null) {
		const [submissionResult] = [
			await db.execute(
				`SELECT id, version, status, payable_hours, evidence,
                submitted_at, payroll_slip_id
           FROM employee_timesheet_submissions
          WHERE id = ?
          LIMIT 1`,
				[submissionId]
			),
		];
		recordedWork = recordedWorkOf(rowsOf(submissionResult)[0] ?? null);
	}

	const review = period
		? await loadDraftReview(db, period.month, [slip])
		: emptyReview();
	const stale = review.slips[0] ?? null;
	// A `processing` run still exposes its unsubmitted drafts for review (#494);
	// only a finalized/paid run closes them.
	const draft =
		(!run || run.status === 'draft' || run.status === 'processing') &&
		slip.payment_status !== 'paid' &&
		(slip.submitted_at === null || slip.submitted_at === undefined);

	return {
		slip: { ...slip, additional_salaries: additionalSalaries },
		salary_context: contexts[0] ?? null,
		additional_salaries: additionalSalaries,
		pay_basis:
			slip.pay_basis === 'monthly' || slip.pay_basis === 'hourly'
				? slip.pay_basis
				: null,
		payable_hours:
			slip.payable_hours === null || slip.payable_hours === undefined
				? null
				: String(slip.payable_hours),
		recorded_work: recordedWork,
		provenance: parsePricedFrom(slip.priced_from),
		lines: SLIP_LINE_COMPONENTS.map((component) => ({
			...component,
			amount: toNumber(R(decimalValue(slip[component.key]))),
		})),
		totals: {
			total_earnings: toNumber(R(decimalValue(slip.total_earnings))),
			total_deductions: toNumber(R(decimalValue(slip.total_deductions))),
			net_pay: toNumber(R(decimalValue(slip.net_pay))),
			total_employer_contributions: toNumber(
				R(decimalValue(slip.total_employer_contributions))
			),
			employer_cost: toNumber(R(decimalValue(slip.employer_cost))),
		},
		run,
		draft,
		editable: draft && !(stale?.stale ?? false),
		can_recalculate: draft,
		stale: stale?.stale ?? false,
		stale_reasons: stale?.reasons ?? [],
	};
}

export interface DraftMutationFailure {
	ok: false;
	status: number;
	code: string;
	error: string;
	stale_reasons?: DraftReviewReason[];
}

type DraftMutationResult =
	| {
			ok: true;
			slip: Row;
			before: Record<string, unknown>;
			after: Record<string, unknown>;
	  }
	| DraftMutationFailure;

const readSlip = async (db: Db, slipId: number): Promise<Row | null> => {
	const [result] = await db.execute(
		`SELECT * FROM payroll_slips WHERE id = ? LIMIT 1`,
		[slipId]
	);
	return rowsOf(result)[0] ?? null;
};

const readSlipForUpdate = async (
	db: Db,
	slipId: number
): Promise<Row | null> => {
	const [result] = await db.execute(
		`SELECT * FROM payroll_slips WHERE id = ? LIMIT 1 FOR UPDATE`,
		[slipId]
	);
	return rowsOf(result)[0] ?? null;
};

/** A paid or submitted slip is no longer an editable draft. */
function draftSlipRefusal(slip: Row): DraftMutationFailure | null {
	if (slip.payment_status === 'paid') {
		return {
			ok: false,
			status: 409,
			code: 'payroll_slip_paid',
			error: 'A paid Payroll Slip is permanent and cannot be edited.',
		};
	}
	// #494 writes `submitted_at`; a submitted slip is the recorded Payroll Slip
	// and is no longer a draft, even if the column does not exist yet.
	if (slip.submitted_at !== null && slip.submitted_at !== undefined) {
		return {
			ok: false,
			status: 409,
			code: 'payroll_slip_submitted',
			error: 'A submitted Payroll Slip is recorded and cannot be edited.',
		};
	}
	return null;
}

/**
 * Take the month's Payroll Run lock before the slip row.
 *
 * The documented payroll lock order is `payroll_runs` → employees → agreement
 * rows. Reading the slip FOR UPDATE first would invert it against Generate and
 * payment, so the command peeks at the slip's month without a lock, locks the
 * run, and only then locks the slip it will write.
 */
async function lockDraftMonth(
	db: Db,
	slip: Row
): Promise<{
	period: ReturnType<typeof payrollPeriod>;
	refusal: DraftMutationFailure | null;
}> {
	const period = payrollPeriod(slip.month);
	if (!period) {
		return {
			period,
			refusal: {
				ok: false,
				status: 422,
				code: 'payroll_slip_unpriceable',
				error: 'This Payroll Slip has no valid month.',
			},
		};
	}
	// Settings before the run row: a cutover selection either commits before this
	// review prices the month or waits for the shared lock.
	await lockPayrollCutover(db as never, { shared: true });
	const run = await findPayrollRun(db as never, period, { forUpdate: true });
	// A `processing` run is locked against regeneration but still has
	// unsubmitted drafts (#494): refusing review would make a failed slip
	// impossible to recalculate before the next submit attempt. Only a
	// finalized/paid run closes draft review.
	if (run && (run.status === 'finalized' || run.status === 'paid')) {
		return {
			period,
			refusal: {
				ok: false,
				status: 409,
				code: 'payroll_run_locked',
				error:
					'The Payroll Run for this month is locked, so its Payroll Slips cannot be reviewed.',
			},
		};
	}
	return { period, refusal: null };
}

const PRICING_SNAPSHOT_KEYS = [
	...SLIP_LINE_COMPONENTS.map((component) => component.key),
	'total_earnings',
	'total_deductions',
	'net_pay',
	'total_employer_contributions',
	'employer_cost',
	'agreed_monthly_gross',
	'agreed_hourly_wage',
	'payable_hours',
	'timesheet_submission_id',
	'timesheet_submission_version',
	'salary_profile_id',
	'salary_profile_source',
];

/** The money a review action displaced and wrote, as JSON-safe numbers. */
function pricingSnapshot(row: Row): Record<string, unknown> {
	const snapshot: Record<string, unknown> = {};
	for (const key of PRICING_SNAPSHOT_KEYS) {
		const value = row[key];
		snapshot[key] =
			value === null || value === undefined || value === ''
				? null
				: Number.isFinite(Number(value))
					? Number(value)
					: value;
	}
	snapshot.pay_basis =
		row.pay_basis === 'monthly' || row.pay_basis === 'hourly'
			? row.pay_basis
			: null;
	const recorded = parsePricedFrom(row.priced_from);
	if (recorded?.additional_salaries?.length) {
		snapshot.additional_salaries = recorded.additional_salaries;
	}
	return snapshot;
}

export interface EditDraftSlipInput {
	slipId: number;
	component: string;
	amount: unknown;
	reason: string;
	performedBy: unknown;
}

/**
 * Edit exactly one stored earning or deduction line on a draft.
 *
 * The stale check is deliberate: a draft priced from a source that has since
 * moved must be recalculated first, because a line edit applied on top of
 * last month's inputs would hide the change. Recalculation is the path that
 * clears staleness.
 */
export async function editDraftSlip(
	db: Db,
	input: EditDraftSlipInput
): Promise<DraftMutationResult> {
	const peeked = await readSlip(db, input.slipId);
	if (!peeked) {
		return {
			ok: false,
			status: 404,
			code: 'payroll_slip_not_found',
			error: 'Payroll Slip not found',
		};
	}
	const { period, refusal: monthRefusal } = await lockDraftMonth(db, peeked);
	if (monthRefusal) return monthRefusal;
	const slip = await readSlipForUpdate(db, input.slipId);
	if (!slip) {
		return {
			ok: false,
			status: 404,
			code: 'payroll_slip_not_found',
			error: 'Payroll Slip not found',
		};
	}
	const slipRefusal = draftSlipRefusal(slip);
	if (slipRefusal) return slipRefusal;

	const review = period
		? await loadDraftReview(db, period.month, [slip])
		: emptyReview();
	const stale = review.slips[0] ?? null;
	if (stale?.stale) {
		return {
			ok: false,
			status: 409,
			code: 'payroll_slip_stale',
			error:
				'This draft priced sources that have since changed. Recalculate it before editing a line.',
			stale_reasons: stale.reasons,
		};
	}

	let change;
	try {
		change = recomputeSlipTotals(slip, input.component, input.amount);
	} catch (error) {
		return {
			ok: false,
			status: 400,
			code: 'payroll_slip_invalid_amount',
			error: error instanceof Error ? error.message : String(error),
		};
	}

	const adjustmentLines = await loadAdditionalSalaryLinesForSlip(db, slip);
	const adjusted = additionalSalaryTotals(
		{
			total_earnings: change.after.total_earnings,
			total_deductions: change.after.total_deductions,
			total_employer_contributions:
				change.after.total_employer_contributions,
		},
		adjustmentLines
	);
	change.values.total_earnings = R(adjusted.total_earnings).toFixed(2);
	change.values.total_deductions = R(adjusted.total_deductions).toFixed(2);
	change.values.net_pay = R(adjusted.net_pay).toFixed(2);
	change.values.employer_cost = R(adjusted.employer_cost).toFixed(2);
	change.after.total_earnings = adjusted.total_earnings;
	change.after.total_deductions = adjusted.total_deductions;
	change.after.net_pay = adjusted.net_pay;
	change.after.employer_cost = adjusted.employer_cost;
	change.before.total_earnings = Number(slip.total_earnings ?? 0);
	change.before.total_deductions = Number(slip.total_deductions ?? 0);
	change.before.net_pay = Number(slip.net_pay ?? 0);
	change.before.employer_cost = Number(slip.employer_cost ?? 0);

	// DA is read back through `da_used` when the month has no scheduled rate
	// (`slipFigures`), so editing DA must move both columns or the screen would
	// keep showing the old split. Total Basic+DA follows the edited amount.
	const setParts = [`${change.component.key} = ?`];
	const params: (string | number)[] = [change.values.amount];
	if (change.component.key === 'da') {
		setParts.push('da_used = ?');
		params.push(change.values.amount);
	}
	setParts.push(
		'total_earnings = ?',
		'total_deductions = ?',
		'net_pay = ?',
		'employer_cost = ?'
	);
	params.push(
		change.values.total_earnings,
		change.values.total_deductions,
		change.values.net_pay,
		change.values.employer_cost,
		Number(slip.id)
	);

	await db.execute(
		`UPDATE payroll_slips SET ${setParts.join(', ')} WHERE id = ?`,
		params
	);

	await recordPayrollAudit(db, {
		entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_SLIP,
		entityId: Number(slip.id),
		action: PAYROLL_AUDIT_ACTION.EDIT_COMPONENT,
		employeeId: positiveInteger(slip.employee_id),
		month: period ? period.monthNumber : null,
		year: period ? period.year : null,
		performedBy: input.performedBy as string | number | null,
		oldValues: {
			component: change.component.key,
			kind: change.component.kind,
			amount: change.before.amount,
			total_earnings: change.before.total_earnings,
			total_deductions: change.before.total_deductions,
			net_pay: change.before.net_pay,
			employer_cost: change.before.employer_cost,
		},
		newValues: {
			component: change.component.key,
			kind: change.component.kind,
			amount: change.after.amount,
			total_earnings: change.after.total_earnings,
			total_deductions: change.after.total_deductions,
			net_pay: change.after.net_pay,
			employer_cost: change.after.employer_cost,
			reason: input.reason,
		},
		required: true,
	});

	const updated: Row = {
		...slip,
		[change.component.key]: change.values.amount,
		...(change.component.key === 'da' ? { da_used: change.values.amount } : {}),
		total_earnings: change.values.total_earnings,
		total_deductions: change.values.total_deductions,
		net_pay: change.values.net_pay,
		employer_cost: change.values.employer_cost,
	};
	return {
		ok: true,
		slip: updated,
		before: {
			amount: change.before.amount,
			total_earnings: change.before.total_earnings,
			total_deductions: change.before.total_deductions,
			net_pay: change.before.net_pay,
			employer_cost: change.before.employer_cost,
		},
		after: {
			amount: change.after.amount,
			total_earnings: change.after.total_earnings,
			total_deductions: change.after.total_deductions,
			net_pay: change.after.net_pay,
			employer_cost: change.after.employer_cost,
		},
	};
}

export interface RecalculateDraftSlipInput {
	slipId: number;
	reason: string;
	performedBy: unknown;
}

/**
 * Re-derive one draft from the current agreed terms and submitted Timesheet.
 *
 * This is the only action that clears staleness: it replaces every pricing
 * column and the `priced_from` snapshot in place (never a second slip), and it
 * records a required audit entry with both snapshots and the reason. A
 * current payrolled Timesheet or an unpriceable agreement is a named refusal,
 * exactly as generation would report it.
 */
export async function recalculateDraftSlip(
	db: Db,
	input: RecalculateDraftSlipInput
): Promise<DraftMutationResult> {
	const peeked = await readSlip(db, input.slipId);
	if (!peeked) {
		return {
			ok: false,
			status: 404,
			code: 'payroll_slip_not_found',
			error: 'Payroll Slip not found',
		};
	}
	const { period, refusal: monthRefusal } = await lockDraftMonth(db, peeked);
	if (monthRefusal) return monthRefusal;
	const slip = await readSlipForUpdate(db, input.slipId);
	if (!slip) {
		return {
			ok: false,
			status: 404,
			code: 'payroll_slip_not_found',
			error: 'Payroll Slip not found',
		};
	}
	const slipRefusal = draftSlipRefusal(slip);
	if (slipRefusal) return slipRefusal;

	const employeeId = positiveInteger(slip.employee_id);
	if (!period || employeeId === null) {
		return {
			ok: false,
			status: 422,
			code: 'payroll_slip_unpriceable',
			error: 'This Payroll Slip has no valid month or Employee to reprice.',
		};
	}

	await lockSalaryEmployees(db, [employeeId]);
	const roster = await loadPayrollRunRoster(db, period.month, {
		employeeIds: [employeeId],
		forUpdate: true,
	});
	const rosterMemberRows = Array.isArray(roster.members)
		? (roster.members as unknown as Row[])
		: [];
	const member =
		rosterMemberRows.find(
			(entry) => Number(entry.employee_id) === employeeId
		) ?? null;
	const generationRefusal = payrollGenerationRefusal(
		member as never,
		employeeId,
		period.month
	);
	if (generationRefusal) {
		return {
			ok: false,
			status: generationRefusal.status ?? 422,
			code: generationRefusal.code ?? 'payroll_slip_unpriceable',
			error: generationRefusal.message,
		};
	}

	let payroll: Record<string, unknown> | null = null;
	try {
		payroll = await calculateEmployeePayroll(employeeId, period.month, {
			db,
			roster,
			salaryProfile: member?.salary_profile as never,
		} as never);
	} catch (error) {
		if (error instanceof PayrollGenerationError) {
			return {
				ok: false,
				status: error.status ?? 422,
				code: error.code ?? 'payroll_slip_unpriceable',
				error: error.message,
			};
		}
		throw error;
	}
	if (!payroll) {
		return {
			ok: false,
			status: 422,
			code: 'payroll_slip_unpriceable',
			error: 'No covering Salary Profile can price this Payroll Slip.',
		};
	}

	const update = buildSlipPricingUpdate(payroll, member as never);
	await db.execute(
		`UPDATE payroll_slips
        SET ${update.columns.map((column) => `${column} = ?`).join(', ')}
      WHERE id = ?`,
		[...update.params, slip.id]
	);
	const updated: Row = { ...slip };
	update.columns.forEach((column, index) => {
		updated[column] = update.params[index];
	});
	const additionalSalaries = await syncDraftAdditionalSalaries(db, {
		slipId: Number(slip.id),
		employeeId,
		month: period.month,
		slip: updated,
		now: new Date(),
	});

	// Recalculation is a fresh payroll use of the agreement it selected. A
	// repeat of the same agreement/month is an evidence no-op; a genuinely new
	// agreement is protected exactly as generation protects it.
	await recordSalaryAgreementUse(db, {
		employeeId,
		agreementId: Number(member?.profile_id),
		agreementSource: member?.profile_source as never,
		month: period.month,
		evidence: 'payroll_generation',
		evidenceContext: { action: 'recalculate' },
		actorId: positiveInteger(input.performedBy),
	});

	if (additionalSalaries.changed) {
		updated.total_earnings = additionalSalaries.totals.total_earnings;
		updated.total_deductions = additionalSalaries.totals.total_deductions;
		updated.net_pay = additionalSalaries.totals.net_pay;
		updated.employer_cost = additionalSalaries.totals.employer_cost;
		updated.priced_from = additionalSalaries.priced_from;
	}
	const after = pricingSnapshot(updated);
	if (additionalSalaries.snapshot.length > 0) {
		after.additional_salaries = additionalSalaries.snapshot;
	}
	after.reason = input.reason;

	await recordPayrollAudit(db, {
		entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_SLIP,
		entityId: Number(slip.id),
		action: PAYROLL_AUDIT_ACTION.RECALCULATE,
		employeeId,
		month: period.monthNumber,
		year: period.year,
		performedBy: input.performedBy as string | number | null,
		oldValues: pricingSnapshot(slip),
		newValues: after,
		required: true,
	});

	return {
		ok: true,
		slip: updated,
		before: pricingSnapshot(slip),
		after,
	};
}
