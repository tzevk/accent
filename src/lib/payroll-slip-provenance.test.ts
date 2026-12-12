import { describe, expect, it } from 'vitest';
import {
	comparePricedFrom,
	parsePricedFrom,
	pricedFromFromSources,
	pricedFromOf,
} from './payroll-slip-provenance';

/**
 * Staleness is proven by comparing the sources a draft slip recorded when it
 * was priced with the sources as they are now. Only the affected slip is
 * flagged: this module is a pure comparator over one recorded snapshot and one
 * current snapshot, so an unrelated Employee's draft cannot be marked stale by
 * another Employee's source change.
 */
const member = {
	employee_id: 11,
	profile_id: 12,
	profile_source: 'employee_salary_profile',
	employment_start: '2026-01-01',
	employment_end: null,
	salary_profile: { effective_from: '2026-01-01' },
};

const hourlyPayroll = {
	pay_basis: 'hourly',
	agreed_monthly_gross: null,
	agreed_hourly_wage: 500,
	payable_hours: '168.5000',
	timesheet_submission_id: 31,
	timesheet_submission_version: 2,
	proration: null,
	attendance: {
		standard_working_days: 22,
		unpaid_leave: [],
		holiday_dates: [],
	},
	logged_hours: 0,
};

const monthlyPayroll = {
	pay_basis: 'monthly',
	agreed_monthly_gross: 88000,
	agreed_hourly_wage: null,
	payable_hours: null,
	timesheet_submission_id: null,
	timesheet_submission_version: null,
	proration: {
		month_working_days: 22,
		employment_working_days: 22,
		unpaid_leave_days: 1,
		paid_working_days: 21,
	},
	attendance: {
		standard_working_days: 22,
		unpaid_leave: [{ date: '2026-08-10', days: 1 }],
		holiday_dates: ['2026-08-15'],
	},
	logged_hours: 0,
};

const hourlyCurrent = (overrides: Record<string, unknown> = {}) =>
	pricedFromFromSources({
		payBasis: 'hourly',
		salary: {
			agreement_id: 12,
			agreement_source: 'employee_salary_profile',
			effective_from: '2026-01-01',
			pay_basis: 'hourly',
			agreed_monthly_gross: null,
			agreed_hourly_wage: 500,
		},
		employment: { start: '2026-01-01', end: null },
		timesheet: {
			submission_id: 31,
			version: 2,
			status: 'submitted',
			payable_hours: '168.5000',
		},
		...overrides,
	});

const monthlyCurrent = (overrides: Record<string, unknown> = {}) =>
	pricedFromFromSources({
		payBasis: 'monthly',
		salary: {
			agreement_id: 12,
			agreement_source: 'employee_salary_profile',
			effective_from: '2026-01-01',
			pay_basis: 'monthly',
			agreed_monthly_gross: 88000,
			agreed_hourly_wage: null,
		},
		employment: { start: '2026-01-01', end: null },
		proration: {
			month_working_days: 22,
			employment_working_days: 22,
			unpaid_leave_days: 1,
			paid_working_days: 21,
		},
		attendance: {
			standard_working_days: 22,
			unpaid_leave: [{ date: '2026-08-10', days: 1 }],
			holiday_dates: ['2026-08-15'],
		},
		...overrides,
	});

describe('draft slip provenance', () => {
	it('records the agreement, Timesheet version, employment and attendance used', () => {
		const hourly = pricedFromOf(hourlyPayroll, member);
		expect(hourly).toMatchObject({
			version: 1,
			pay_basis: 'hourly',
			salary: {
				agreement_id: 12,
				agreement_source: 'employee_salary_profile',
				effective_from: '2026-01-01',
				agreed_hourly_wage: '500.00',
			},
			timesheet: {
				submission_id: 31,
				version: 2,
				status: 'submitted',
				payable_hours: '168.5000',
			},
			employment: { start: '2026-01-01', end: null },
		});

		const monthly = pricedFromOf(monthlyPayroll, member);
		expect(monthly).toMatchObject({
			pay_basis: 'monthly',
			proration: {
				month_working_days: '22.00',
				paid_working_days: '21.00',
			},
			attendance: {
				standard_working_days: '22.00',
				unpaid_leave: [{ date: '2026-08-10', days: '1.00' }],
				holiday_dates: ['2026-08-15'],
			},
		});
		expect(monthly.timesheet).toBeNull();
	});

	it('parses a stored snapshot and ignores garbage', () => {
		const stored = pricedFromOf(hourlyPayroll, member);
		expect(parsePricedFrom(JSON.stringify(stored))).toMatchObject({
			pay_basis: 'hourly',
		});
		expect(parsePricedFrom(stored)).toMatchObject({ version: 1 });
		expect(parsePricedFrom(null)).toBeNull();
		expect(parsePricedFrom('not-json')).toBeNull();
		expect(parsePricedFrom('[]')).toBeNull();
	});

	it('reports no stale reasons when the sources are unchanged', () => {
		expect(
			comparePricedFrom(pricedFromOf(hourlyPayroll, member), hourlyCurrent())
		).toEqual([]);
		expect(
			comparePricedFrom(pricedFromOf(monthlyPayroll, member), monthlyCurrent())
		).toEqual([]);
	});

	it('flags a resubmitted Timesheet only for the recorded version', () => {
		const reasons = comparePricedFrom(
			pricedFromOf(hourlyPayroll, member),
			hourlyCurrent({
				timesheet: {
					submission_id: 32,
					version: 3,
					status: 'submitted',
					payable_hours: '168.5000',
				},
			})
		);

		expect(reasons).toEqual([
			expect.objectContaining({ code: 'timesheet_resubmitted' }),
		]);
		expect(reasons[0].detail).toMatch(/version 2/i);
		expect(reasons[0].detail).toMatch(/version 3/i);
	});

	it('flags a missing or unpayable current submission', () => {
		expect(
			comparePricedFrom(
				pricedFromOf(hourlyPayroll, member),
				hourlyCurrent({ timesheet: null })
			)
		).toEqual([expect.objectContaining({ code: 'timesheet_missing' })]);

		expect(
			comparePricedFrom(
				pricedFromOf(hourlyPayroll, member),
				hourlyCurrent({
					timesheet: {
						submission_id: 31,
						version: 2,
						status: 'payrolled',
						payable_hours: '168.5000',
					},
				})
			)
		).toEqual([
			expect.objectContaining({ code: 'timesheet_unavailable' }),
		]);
	});

	it('flags a changed salary agreement and changed agreed terms separately', () => {
		const recorded = pricedFromOf(hourlyPayroll, member);

		expect(
			comparePricedFrom(
				recorded,
				hourlyCurrent({
					salary: {
						agreement_id: 13,
						agreement_source: 'employee_salary_profile',
						effective_from: '2026-08-01',
						pay_basis: 'hourly',
						agreed_monthly_gross: null,
						agreed_hourly_wage: 500,
					},
				})
			)
		).toEqual([
			expect.objectContaining({ code: 'salary_agreement_changed' }),
		]);

		const monthlyRecorded = pricedFromOf(monthlyPayroll, member);
		expect(
			comparePricedFrom(
				monthlyRecorded,
				monthlyCurrent({
					salary: {
						agreement_id: 12,
						agreement_source: 'employee_salary_profile',
						effective_from: '2026-01-01',
						pay_basis: 'monthly',
						agreed_monthly_gross: 90000,
						agreed_hourly_wage: null,
					},
				})
			)
		).toEqual([
			expect.objectContaining({ code: 'salary_terms_changed' }),
		]);
	});

	it('flags changed employment dates', () => {
		expect(
			comparePricedFrom(
				pricedFromOf(monthlyPayroll, member),
				monthlyCurrent({
					employment: { start: '2026-08-05', end: null },
				})
			)
		).toEqual([expect.objectContaining({ code: 'employment_changed' })]);
	});

	it('flags only changed confirmed unpaid leave, not a punch change', () => {
		const recorded = pricedFromOf(monthlyPayroll, member);

		expect(
			comparePricedFrom(
				recorded,
				monthlyCurrent({
					proration: {
						month_working_days: 22,
						employment_working_days: 22,
						unpaid_leave_days: 2,
						paid_working_days: 20,
					},
					attendance: {
						standard_working_days: 22,
						unpaid_leave: [
							{ date: '2026-08-10', days: 1 },
							{ date: '2026-08-11', days: 1 },
						],
						holiday_dates: ['2026-08-15'],
					},
				})
			)
		).toEqual([expect.objectContaining({ code: 'attendance_changed' })]);

		// A different present/absent count that is not confirmed unpaid leave
		// does not price a monthly month and must not flag it.
		expect(
			comparePricedFrom(
				recorded,
				monthlyCurrent({
					attendance: {
						standard_working_days: 22,
						unpaid_leave: [{ date: '2026-08-10', days: 1 }],
						holiday_dates: ['2026-08-15'],
						days_present: 4,
					},
				})
			)
		).toEqual([]);
	});

	it('flags changed recorded work for a legacy CTC × Logged Hours draft', () => {
		const legacyPayroll = {
			pay_basis: null,
			agreed_monthly_gross: null,
			agreed_hourly_wage: null,
			payable_hours: null,
			timesheet_submission_id: null,
			timesheet_submission_version: null,
			proration: null,
			attendance: { standard_working_days: 22 },
			logged_hours: 100,
		};
		const current = pricedFromFromSources({
			payBasis: null,
			salary: {
				agreement_id: 12,
				agreement_source: 'employee_salary_profile',
				effective_from: '2026-01-01',
				pay_basis: null,
				agreed_monthly_gross: null,
				agreed_hourly_wage: null,
			},
			employment: { start: '2026-01-01', end: null },
			loggedHours: 120,
		});

		expect(
			comparePricedFrom(pricedFromOf(legacyPayroll, member), current)
		).toEqual([expect.objectContaining({ code: 'work_hours_changed' })]);
	});

	it('does not compare Timesheet evidence for a monthly agreement', () => {
		expect(
			comparePricedFrom(
				pricedFromOf(monthlyPayroll, member),
				monthlyCurrent({
					timesheet: {
						submission_id: 99,
						version: 1,
						status: 'submitted',
						payable_hours: '10.0000',
					},
				})
			)
		).toEqual([]);
	});
});
