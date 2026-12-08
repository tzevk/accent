import { describe, expect, it } from 'vitest';
import { payrollSubmissionState } from './payroll-run';

/**
 * #486 regression: submission used to count only members whose roster row was
 * already priceable. An expected Employee with no covering agreement vanished
 * from both lists, so `complete` could be true while that person was never
 * paid. These are the pure state contracts behind the run page and Submit.
 */

interface TestMember {
	employee_id: number;
	employee_code: string;
	name: string;
	employee_type: string;
	employment_start: string | null;
	employment_end: string | null;
	profile_date: string | null;
	salary_profile: Record<string, unknown> | null;
	profile_source: string | null;
	profile_id: number | null;
	salary_type: string | null;
	issue: string | null;
	salary_issue?: string | null;
	salary_conflict_ids?: number[];
}

const member = (
	employeeId: number,
	overrides: Partial<TestMember> = {}
): TestMember => ({
	employee_id: employeeId,
	employee_code: `EMP${String(employeeId).padStart(3, '0')}`,
	name: `Employee ${employeeId}`,
	employee_type: 'Payroll',
	employment_start: '2026-01-01',
	employment_end: null,
	profile_date: '2026-08-01',
	salary_profile: { pay_basis: 'monthly', agreed_monthly_gross: 50_000 },
	profile_source: 'employee_salary_profile',
	profile_id: employeeId,
	salary_type: 'monthly',
	issue: null,
	...overrides,
});

const slip = (id: number, employeeId: number, overrides = {}) => ({
	id,
	employee_id: employeeId,
	employee_code: `EMP${String(employeeId).padStart(3, '0')}`,
	name: `Employee ${employeeId}`,
	net_pay: '100.00',
	payment_status: 'pending',
	submitted_at: null,
	...overrides,
});

const roster = (
	members: readonly TestMember[],
	excluded: readonly Record<string, unknown>[] = []
) => ({ month: '2026-08-01', members, excluded });

const summary = (state: {
	unsubmitted: readonly {
		employee_id: number | null;
		reason?: string | null;
		reason_label?: string | null;
	}[];
}): [number, string, string | null][] =>
	state.unsubmitted.map((entry) => [
		Number(entry.employee_id),
		String(entry.reason),
		entry.reason_label ?? null,
	]);

describe('payroll submission state — expected roster blockers (#486)', () => {
	it('names an expected Employee with no covering agreement and stays partial', () => {
		const state = payrollSubmissionState(
			roster(
				[
					member(11),
					member(12, {
						salary_profile: null,
						profile_source: null,
						profile_id: null,
						salary_type: null,
					}),
					member(13),
				],
				[
					{
						employee_id: 40,
						employee_code: 'EMP040',
						name: 'Left Before Month',
						reason: 'Employment ended 2026-07-31',
					},
				]
			),
			[slip(1, 11, { submitted_at: '2026-09-01 10:00:00' })]
		);

		expect(state.complete).toBe(false);
		expect(state.eligible_count).toBe(2);
		expect(state.submitted_count).toBe(1);
		expect(state.unsubmitted_count).toBe(2);
		expect(summary(state)).toEqual([
			[12, 'salary_profile_missing', 'No Salary Profile covers the month'],
			[13, 'missing_slip', 'No Payroll Slip for the month'],
		]);
		expect(state.unsubmitted[0].fix).toEqual({
			label: 'Open Salary Profile',
			href: '/admin/payroll/salary-profiles/12?date=2026-08-01',
		});
		// The person the roster proved left before the month is not expected and
		// never blocks completion.
		expect(
			state.unsubmitted.some((entry) => Number(entry.employee_id) === 40)
		).toBe(false);
	});

	it('completes once the agreement is fixed and every expected draft is submitted', () => {
		const fixed = payrollSubmissionState(
			roster([member(11), member(12), member(13)]),
			[slip(1, 11, { submitted_at: '2026-09-01 10:00:00' })]
		);
		expect(fixed.complete).toBe(false);
		expect(summary(fixed)).toEqual([
			[12, 'missing_slip', 'No Payroll Slip for the month'],
			[13, 'missing_slip', 'No Payroll Slip for the month'],
		]);

		const complete = payrollSubmissionState(
			roster(
				[member(11), member(12), member(13)],
				[
					{
						employee_id: 40,
						employee_code: 'EMP040',
						name: 'Left Before Month',
						reason: 'Employment ended 2026-07-31',
					},
				]
			),
			[
				slip(1, 11, { submitted_at: '2026-09-01 10:00:00' }),
				slip(2, 12, { submitted_at: '2026-09-01 10:05:00' }),
				slip(3, 13, { submitted_at: '2026-09-01 10:10:00' }),
			]
		);

		expect(complete.complete).toBe(true);
		expect(complete.eligible_count).toBe(3);
		expect(complete.submitted_count).toBe(3);
		expect(complete.unsubmitted_count).toBe(0);
		expect(complete.unsubmitted).toEqual([]);
	});

	it('names an unresolved employment window instead of dropping the person', () => {
		const state = payrollSubmissionState(
			roster([
				member(14, {
					issue: 'employment_dates_missing',
					employment_start: null,
					profile_date: null,
				}),
			]),
			[]
		);

		expect(state.complete).toBe(false);
		expect(state.unsubmitted[0]).toMatchObject({
			employee_id: 14,
			reason: 'employment_dates_missing',
			reason_label: 'Employment dates are missing',
		});
	});
});
