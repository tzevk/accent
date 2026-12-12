import type { Decimal } from 'decimal.js';
import { R } from '@/lib/money';

/** DB values arrive as strings, numbers, Decimal or null. */
const decimalValue = (value: unknown): Decimal.Value =>
	(value ?? 0) as Decimal.Value;

/**
 * What a Payroll Slip was priced from (#493, ADR-0039).
 *
 * A draft records the exact sources behind its amounts so a later pay-relevant
 * change can flag that one draft stale: the selected salary agreement and its
 * agreed terms, the submitted Timesheet version and Payable Hours, the
 * employment window, and (for a monthly agreement) the confirmed unpaid leave
 * and holiday dates that prorated it. It is evidence, not a second price: the
 * slip's stored columns remain the snapshot readers trust.
 *
 * The comparison is deliberately narrow. Only a change that can move the pay
 * of *this* price basis flags the draft: an hourly wage ignores attendance, and
 * a monthly wage ignores Timesheet versions. Ordinary punches never flag a
 * monthly slip; only confirmed unpaid leave or the holiday calendar does.
 */

export type StaleReasonCode =
	| 'salary_agreement_changed'
	| 'salary_terms_changed'
	| 'timesheet_added'
	| 'timesheet_resubmitted'
	| 'timesheet_missing'
	| 'timesheet_unavailable'
	| 'employee_no_longer_eligible'
	| 'employment_changed'
	| 'attendance_changed'
	| 'work_hours_changed'
	| 'additional_salary_added'
	| 'additional_salary_unavailable'
	| 'additional_salary_employee_ineligible';

export interface StaleReason {
	code: StaleReasonCode;
	label: string;
	detail?: string;
}

export const STALE_REASON_LABELS: Record<StaleReasonCode, string> = {
	salary_agreement_changed: 'The selected salary agreement changed',
	salary_terms_changed: 'The agreed pay terms changed',
	timesheet_added: 'A Timesheet submission now covers the month',
	timesheet_resubmitted: 'The Timesheet was resubmitted at a new version',
	timesheet_missing: 'The submitted Timesheet the draft priced is missing',
	timesheet_unavailable:
		'The recorded Timesheet version is no longer payable',
	employee_no_longer_eligible:
		'The Employee no longer has a covering salary agreement for the month',
	employment_changed: 'The employment dates used for the month changed',
	attendance_changed:
		'Confirmed unpaid leave or the holiday calendar changed',
	work_hours_changed: 'The recorded work hours changed',
	additional_salary_added:
		'An Additional Salary line now targets this month and is not in the draft',
	additional_salary_unavailable:
		'An Additional Salary line the draft priced is no longer available',
	additional_salary_employee_ineligible:
		'The Employee is no longer active enough to receive the Additional Salary line',
};

/** One Additional Salary line recorded in a draft's pricing evidence. */
export interface PricedAdditionalSalary {
	additional_salary_id: number;
	payroll_correction_id: number;
	source_month: string;
	component: string;
	component_kind: 'earning' | 'deduction';
	amount: string;
}

export interface PricedSalaryAgreement {
	agreement_id: number | null;
	agreement_source: string | null;
	effective_from: string | null;
	pay_basis: 'monthly' | 'hourly' | null;
	agreed_monthly_gross: string | null;
	agreed_hourly_wage: string | null;
}

export interface PricedTimesheet {
	submission_id: number;
	version: number | null;
	status: string;
	payable_hours: string;
}

export interface PricedFrom {
	version: 1;
	pay_basis: 'monthly' | 'hourly' | null;
	salary: PricedSalaryAgreement | null;
	employment: { start: string | null; end: string | null };
	timesheet: PricedTimesheet | null;
	proration: {
		month_working_days: string;
		employment_working_days: string;
		unpaid_leave_days: string;
		paid_working_days: string;
	} | null;
	attendance: {
		standard_working_days: string;
		unpaid_leave: { date: string; days: string }[];
		holiday_dates: string[];
	} | null;
	logged_hours: string | null;
	/** Additional Salary lines this draft priced (#496); absent on older slips. */
	additional_salaries?: PricedAdditionalSalary[];
}

const dateText = (value: unknown): string | null => {
	if (value === null || value === undefined || value === '') return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? null
			: value.toISOString().slice(0, 10);
	}
	const match = String(value).match(/^(\d{4}-\d{2}-\d{2})/);
	return match ? match[1] : null;
};

const nullableMoney = (value: unknown): string | null =>
	value === null || value === undefined || value === ''
		? null
		: R(decimalValue(value)).toFixed(2);

const hoursText = (value: unknown): string =>
	R(decimalValue(value)).toFixed(4);
const daysText = (value: unknown): string =>
	R(decimalValue(value)).toFixed(2);

const payBasisOf = (value: unknown): 'monthly' | 'hourly' | null =>
	value === 'monthly' || value === 'hourly' ? value : null;

const sortedDays = (
	entries: unknown
): { date: string; days: string }[] => {
	if (!Array.isArray(entries)) return [];
	return entries
		.map((entry) => {
			const row =
				entry && typeof entry === 'object'
					? (entry as Record<string, unknown>)
					: null;
			const date = dateText(row?.date ?? row?.attendance_date ?? entry);
			const days = daysText(row?.days ?? row?.leave_days ?? 0);
			return date === null ? null : { date, days };
		})
		.filter((entry): entry is { date: string; days: string } => entry !== null)
		.sort((left, right) => left.date.localeCompare(right.date));
};

const sortedDates = (entries: unknown): string[] => {
	if (!Array.isArray(entries)) return [];
	return [
		...new Set(
			entries
				.map((entry) =>
					dateText(
						entry && typeof entry === 'object'
							? (entry as Record<string, unknown>).date
							: entry
					)
				)
				.filter((date): date is string => date !== null)
		),
	].sort();
};

const attendanceEvidence = (attendance: unknown): PricedFrom['attendance'] => {
	if (!attendance || typeof attendance !== 'object') return null;
	const row = attendance as Record<string, unknown>;
	return {
		standard_working_days: daysText(
			row.standard_working_days ?? row.standardWorkingDays
		),
		unpaid_leave: sortedDays(row.unpaid_leave ?? row.unpaidLeave),
		holiday_dates: sortedDates(row.holiday_dates ?? row.holidayList),
	};
};

const prorationEvidence = (proration: unknown): PricedFrom['proration'] => {
	if (!proration || typeof proration !== 'object') return null;
	const row = proration as Record<string, unknown>;
	return {
		month_working_days: daysText(row.month_working_days),
		employment_working_days: daysText(row.employment_working_days),
		unpaid_leave_days: daysText(row.unpaid_leave_days),
		paid_working_days: daysText(row.paid_working_days),
	};
};

export interface PricedFromSources {
	payBasis: unknown;
	salary: {
		agreement_id: unknown;
		agreement_source: unknown;
		effective_from: unknown;
		pay_basis?: unknown;
		agreed_monthly_gross: unknown;
		agreed_hourly_wage: unknown;
	} | null;
	employment: { start: unknown; end: unknown };
	timesheet?: {
		submission_id: unknown;
		version: unknown;
		status: unknown;
		payable_hours: unknown;
	} | null;
	proration?: unknown;
	attendance?: unknown;
	loggedHours?: unknown;
}

/** Build the comparable provenance document from one set of source values. */
export function pricedFromFromSources({
	payBasis,
	salary,
	employment,
	timesheet,
	proration,
	attendance,
	loggedHours,
}: PricedFromSources): PricedFrom {
	const basis = payBasisOf(payBasis);
	const submissionId =
		timesheet &&
		timesheet.submission_id !== null &&
		timesheet.submission_id !== undefined
			? Number(timesheet.submission_id)
			: null;
	const version =
		timesheet && timesheet.version !== null && timesheet.version !== undefined
			? Number(timesheet.version)
			: null;
	return {
		version: 1,
		pay_basis: basis,
		salary: salary
			? {
					agreement_id:
						salary.agreement_id === null || salary.agreement_id === undefined
							? null
							: Number(salary.agreement_id) || null,
					agreement_source:
						salary.agreement_source === null ||
						salary.agreement_source === undefined
							? null
							: String(salary.agreement_source),
					effective_from: dateText(salary.effective_from),
					pay_basis: payBasisOf(salary.pay_basis ?? basis),
					agreed_monthly_gross: nullableMoney(salary.agreed_monthly_gross),
					agreed_hourly_wage: nullableMoney(salary.agreed_hourly_wage),
				}
			: null,
		employment: {
			start: dateText(employment.start),
			end: dateText(employment.end),
		},
		timesheet:
			basis === 'hourly' && submissionId !== null && Number.isFinite(submissionId)
				? {
						submission_id: submissionId,
						version: Number.isFinite(version) ? version : null,
						status: String(timesheet?.status ?? ''),
						payable_hours: hoursText(timesheet?.payable_hours),
					}
				: null,
		proration: basis === 'monthly' ? prorationEvidence(proration) : null,
		attendance: basis === 'monthly' ? attendanceEvidence(attendance) : null,
		logged_hours:
			basis === null && loggedHours !== null && loggedHours !== undefined
				? daysText(loggedHours)
				: null,
	};
}

/**
 * Build the provenance recorded by generation.
 *
 * `payroll` is the calculation output, so the Timesheet version and Payable
 * Hours are the ones the price actually used; `member` is the roster row that
 * selected the agreement and owns the employment window.
 */
export function pricedFromOf(
	payroll: Record<string, unknown>,
	member: Record<string, unknown> | null
): PricedFrom {
	const profile =
		member && typeof member.salary_profile === 'object'
			? (member.salary_profile as Record<string, unknown>)
			: {};
	const payBasis = payBasisOf(payroll?.pay_basis);
	return pricedFromFromSources({
		payBasis,
		salary: member
			? {
					agreement_id: member.profile_id,
					agreement_source: member.profile_source,
					effective_from: profile.effective_from,
					pay_basis: payBasis,
					agreed_monthly_gross: payroll.agreed_monthly_gross,
					agreed_hourly_wage: payroll.agreed_hourly_wage,
				}
			: null,
		employment: {
			start: member?.employment_start,
			end: member?.employment_end,
		},
		timesheet:
			payroll.timesheet_submission_id !== null &&
			payroll.timesheet_submission_id !== undefined
				? {
						submission_id: payroll.timesheet_submission_id,
						version: payroll.timesheet_submission_version,
						status: 'submitted',
						payable_hours: payroll.payable_hours,
					}
				: null,
		proration: payroll.proration,
		attendance: payroll.attendance,
		loggedHours: payroll.logged_hours,
	});
}

/** Parse a stored `priced_from` JSON document, or null when unusable. */
export function parsePricedFrom(value: unknown): PricedFrom | null {
	if (value === null || value === undefined) return null;
	let parsed = value;
	if (typeof value === 'string') {
		try {
			parsed = JSON.parse(value);
		} catch {
			return null;
		}
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
	const row = parsed as Record<string, unknown>;
	if (row.version !== 1) return null;
	return row as unknown as PricedFrom;
}

const same = (left: unknown, right: unknown): boolean =>
	JSON.stringify(left) === JSON.stringify(right);

const reason = (
	code: StaleReasonCode,
	detail?: string | null
): StaleReason => ({
	code,
	label: STALE_REASON_LABELS[code],
	...(detail ? { detail } : {}),
});

/**
 * Compare what one draft recorded with the sources as they are now.
 *
 * Returns no reasons when either side is unusable — a slip generated before
 * provenance was recorded cannot be proven stale from evidence it does not
 * have. The caller must resolve membership separately: an Employee who is no
 * longer on the month's roster is named by the roster review, not here.
 */
export function comparePricedFrom(
	recorded: PricedFrom | null,
	current: PricedFrom | null
): StaleReason[] {
	if (!recorded || !current) return [];
	const reasons: StaleReason[] = [];

	const recordedSalary = recorded.salary;
	const currentSalary = current.salary;
	if (recordedSalary || currentSalary) {
		if (!recordedSalary || !currentSalary) {
			reasons.push(
				reason(
					'salary_agreement_changed',
					!currentSalary
						? 'No salary agreement covers the month now.'
						: 'A salary agreement covers the month now.'
				)
			);
		} else if (
			!same(recordedSalary.agreement_id, currentSalary.agreement_id) ||
			!same(recordedSalary.agreement_source, currentSalary.agreement_source) ||
			!same(recordedSalary.effective_from, currentSalary.effective_from)
		) {
			reasons.push(
				reason(
					'salary_agreement_changed',
					`Agreement ${recordedSalary.agreement_id ?? '—'} → ${
						currentSalary.agreement_id ?? '—'
					}`
				)
			);
		} else if (
			!same(recordedSalary.pay_basis, currentSalary.pay_basis) ||
			!same(
				recordedSalary.agreed_monthly_gross,
				currentSalary.agreed_monthly_gross
			) ||
			!same(recordedSalary.agreed_hourly_wage, currentSalary.agreed_hourly_wage)
		) {
			reasons.push(
				reason(
					'salary_terms_changed',
					`Recorded ${recordedSalary.pay_basis ?? 'legacy'} terms differ from the agreement now.`
				)
			);
		}
	}

	const recordedTimesheet = recorded.timesheet;
	const currentTimesheet = current.timesheet;
	if (recordedTimesheet || currentTimesheet) {
		if (recordedTimesheet && !currentTimesheet) {
			reasons.push(
				reason(
					'timesheet_missing',
					`Submission #${recordedTimesheet.submission_id} is no longer current.`
				)
			);
		} else if (!recordedTimesheet && currentTimesheet) {
			reasons.push(
				reason(
					'timesheet_added',
					`Submission #${currentTimesheet.submission_id} now covers the month.`
				)
			);
		} else if (recordedTimesheet && currentTimesheet) {
			if (
				!same(
					recordedTimesheet.submission_id,
					currentTimesheet.submission_id
				) ||
				!same(recordedTimesheet.version, currentTimesheet.version)
			) {
				reasons.push(
					reason(
						'timesheet_resubmitted',
						`Submission version ${recordedTimesheet.version ?? '—'} changed to version ${
							currentTimesheet.version ?? '—'
						}`
					)
				);
			} else if (
				recordedTimesheet.status !== 'submitted' ||
				currentTimesheet.status !== 'submitted'
			) {
				reasons.push(
					reason(
						'timesheet_unavailable',
						`Submission status is ${currentTimesheet.status || 'unknown'}.`
					)
				);
			} else if (
				!same(recordedTimesheet.payable_hours, currentTimesheet.payable_hours)
			) {
				reasons.push(
					reason(
						'timesheet_changed' as StaleReasonCode,
						'Payable Hours changed on the recorded version.'
					)
				);
			}
		}
	}

	if (
		!same(recorded.employment.start, current.employment.start) ||
		!same(recorded.employment.end, current.employment.end)
	) {
		reasons.push(
			reason(
				'employment_changed',
				`Employment ${recorded.employment.start ?? '—'} → ${recorded.employment.end ?? 'open'}`
			)
		);
	}

	if (recorded.pay_basis === 'monthly' && current.pay_basis === 'monthly') {
		// The proration counts are the pay-relevant fact: they already fold in
		// the holiday calendar, the employment window, and confirmed unpaid
		// leave. The recorded dated evidence is for the reviewer's display; a
		// holiday moved onto a non-working day (or a punch) does not change pay
		// and must not flag the draft.
		if (
			(recorded.proration === null) !== (current.proration === null) ||
			(recorded.proration &&
				current.proration &&
				!same(recorded.proration, current.proration))
		) {
			reasons.push(
				reason(
					'attendance_changed',
					'The working-day proration of the month changed.'
				)
			);
		}
	}

	if (
		recorded.logged_hours !== null &&
		current.logged_hours !== null &&
		!same(recorded.logged_hours, current.logged_hours)
	) {
		reasons.push(
			reason(
				'work_hours_changed',
				`Recorded hours ${recorded.logged_hours} → ${current.logged_hours}.`
			)
		);
	}

	return reasons;
}
