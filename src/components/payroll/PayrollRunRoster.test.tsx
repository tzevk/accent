// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
	PayrollRunRoster,
	type PayrollRunRosterReadiness,
} from './PayrollRunRoster';

const liveReadiness: PayrollRunRosterReadiness = {
	basis: 'live',
	eligible_count: 2,
	slip_count: 1,
	missing_slip_count: 1,
	missing_profile_count: 1,
	ambiguous_salary_count: 1,
	unpriced_salary_count: 0,
	employment_issue_count: 0,
	unexpected_slip_count: 0,
	excluded_count: 1,
	can_finalize: false,
	stream_counts: { payroll: 1, contract: 1, unresolved: 2 },
	partial_month_count: 1,
	blockers: [
		{
			employee_id: 12,
			employee_code: 'EMP-2',
			name: 'Kabir Shah',
			pay_stream: 'unresolved',
			code: 'salary_profile_missing',
			message: 'No Salary Profile covers 2026-10-01',
			action:
				'Create a Salary Profile for Kabir Shah covering 2026-10-01, then regenerate the roster.',
		},
		{
			employee_id: 13,
			employee_code: 'EMP-3',
			name: 'Tara Menon',
			pay_stream: 'contract',
			code: 'missing_slip',
			message: 'No Payroll Slip for this month',
			action: 'Generate a Payroll Slip for Tara Menon for this month.',
		},
	],
	roster: {
		month: '2026-10-01',
		basis: 'live',
		stream_counts: { payroll: 1, contract: 1, unresolved: 2 },
		partial_month_count: 1,
		members: [
			{
				employee_id: 11,
				employee_code: 'EMP-1',
				name: 'Asha Rao',
				employee_type: 'Payroll',
				pay_stream: 'payroll',
				salary_type: 'monthly',
				profile_id: 10,
				profile_source: 'employee_salary_profile',
				employment_start: '2026-01-05',
				employment_end: null,
				partial_month: false,
				joined_in_month: false,
				left_in_month: false,
				has_slip: true,
				blockers: [],
			},
			{
				employee_id: 13,
				employee_code: 'EMP-3',
				name: 'Tara Menon',
				employee_type: 'Contract',
				pay_stream: 'contract',
				salary_type: 'contract',
				profile_id: 30,
				profile_source: 'employee_salary_profile',
				employment_start: '2026-10-12',
				employment_end: null,
				partial_month: true,
				joined_in_month: true,
				left_in_month: false,
				has_slip: false,
				blockers: [
					{
						code: 'missing_slip',
						message: 'No Payroll Slip for this month',
						action: 'Generate a Payroll Slip for Tara Menon for this month.',
					},
				],
			},
			{
				employee_id: 12,
				employee_code: 'EMP-2',
				name: 'Kabir Shah',
				employee_type: 'Contract',
				pay_stream: 'unresolved',
				salary_type: null,
				profile_id: null,
				profile_source: null,
				employment_start: '2026-02-01',
				employment_end: '2026-10-20',
				partial_month: true,
				joined_in_month: false,
				left_in_month: true,
				has_slip: false,
				blockers: [
					{
						code: 'salary_profile_missing',
						message: 'No Salary Profile covers 2026-10-01',
						action:
							'Create a Salary Profile for Kabir Shah covering 2026-10-01, then regenerate the roster.',
					},
				],
			},
		],
		excluded: [
			{
				employee_id: 40,
				employee_code: 'EMP-40',
				name: 'Left Before Month',
				reason: 'Employment ended 2026-09-30 (before 2026-10-01)',
			},
		],
	},
};

describe('PayrollRunRoster', () => {
	it('shows every stream, employment dates and partial months for the whole month', () => {
		render(<PayrollRunRoster readiness={liveReadiness} monthLabel="October 2026" />);

		expect(screen.getByText('Payroll Run Roster — October 2026')).toBeTruthy();
		// Both streams are listed; the slips stream filter is not applied here.
		expect(screen.getAllByText('Contract').length).toBeGreaterThan(0);
		expect(screen.getAllByText('Payroll').length).toBeGreaterThan(0);
		expect(screen.getAllByText(/Unresolved agreement/).length).toBeGreaterThan(0);
		// Employment dates and partial-month markers.
		expect(screen.getAllByText(/2026-10-12/).length).toBeGreaterThan(0);
		expect(screen.getByText(/Joins 2026-10-12/)).toBeTruthy();
		expect(screen.getAllByText(/2026-10-20/).length).toBeGreaterThan(0);
		expect(screen.getByText(/Leaves 2026-10-20/)).toBeTruthy();
		expect(screen.getByText(/2026-01-05/)).toBeTruthy();
	});

	it('names blockers with corrective actions, including the other stream', () => {
		render(<PayrollRunRoster readiness={liveReadiness} monthLabel="October 2026" />);

		expect(screen.getAllByText(/Kabir Shah/).length).toBeGreaterThan(0);
		expect(screen.getAllByText(/Create a Salary Profile for Kabir Shah/).length)
			.toBeGreaterThan(0);
		expect(screen.getAllByText(/Generate a Payroll Slip for Tara Menon/).length)
			.toBeGreaterThan(0);
		expect(screen.getByText(/Left Before Month/)).toBeTruthy();
	});

	it('presents a frozen roster as saved history, not live data', () => {
		const taraBlockers =
			liveReadiness.roster?.members.find(
				(member) => member.employee_id === 13
			)?.blockers ?? [];
		const frozen: PayrollRunRosterReadiness = {
			...liveReadiness,
			basis: 'frozen',
			blockers: taraBlockers.map((b) => ({
				...b,
				employee_id: 13,
				employee_code: 'EMP-3',
				name: 'Tara Menon',
				pay_stream: 'contract' as const,
			})),
			roster: {
				...liveReadiness.roster,
				basis: 'frozen',
				version: 2,
				frozen_at: '2026-11-01 09:00:00',
			},
		};
		render(<PayrollRunRoster readiness={frozen} monthLabel="October 2026" />);

		expect(screen.getByText(/Saved at finalization/)).toBeTruthy();
		expect(screen.getByText(/version 2/)).toBeTruthy();
		expect(screen.getAllByText(/2026-10-12/).length).toBeGreaterThan(0);
	});

	it('marks a stale draft instead of Generated in the roster (#510)', () => {
		render(
			<PayrollRunRoster
				readiness={{
					...liveReadiness,
					stale_employees: [
						{
							employee_id: 11,
							employee_name: 'Asha Rao',
							reason: 'missing_snapshot',
						},
					],
				}}
				monthLabel="October 2026"
			/>
		);

		expect(screen.getByText(/Stale — regenerate/)).toBeTruthy();
	});

	it('does not invent a roster for a legacy run with no saved snapshot', () => {
		render(
			<PayrollRunRoster
				readiness={{
					basis: 'legacy',
					eligible_count: null,
					roster: {
						month: '2026-10-01',
						basis: 'legacy',
						members: [],
						blockers: [],
						stream_counts: { payroll: 0, contract: 0, unresolved: 0 },
						partial_month_count: 0,
						excluded: [],
					},
					blockers: [],
					stream_counts: { payroll: 0, contract: 0, unresolved: 0 },
					partial_month_count: 0,
				}}
				monthLabel="October 2026"
			/>
		);

		expect(screen.getByText(/no saved employee roster/i)).toBeTruthy();
		expect(screen.queryByText(/Asha Rao/)).toBeNull();
	});
});
