// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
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
		render(
			<PayrollRunRoster readiness={liveReadiness} monthLabel="October 2026" />
		);

		expect(screen.getByText('Employees — October 2026')).toBeTruthy();
		expect(screen.getByText('Updated now')).toBeTruthy();
		// Both streams are listed; the slips stream filter is not applied here.
		expect(screen.getAllByText('Contract').length).toBeGreaterThan(0);
		expect(screen.getAllByText('Payroll').length).toBeGreaterThan(0);
		expect(screen.getAllByText(/Unresolved agreement/).length).toBeGreaterThan(
			0
		);
		// Employment dates and partial-month markers.
		expect(screen.getAllByText(/2026-10-12/).length).toBeGreaterThan(0);
		expect(screen.getByText(/Joins 2026-10-12/)).toBeTruthy();
		expect(screen.getAllByText(/2026-10-20/).length).toBeGreaterThan(0);
		expect(screen.getByText(/Leaves 2026-10-20/)).toBeTruthy();
		expect(screen.getByText(/2026-01-05/)).toBeTruthy();
	});

	it('names blockers with corrective actions, including the other stream', () => {
		render(
			<PayrollRunRoster readiness={liveReadiness} monthLabel="October 2026" />
		);

		expect(screen.getByText('Fix before finalizing')).toBeTruthy();
		expect(screen.getAllByText(/Kabir Shah/).length).toBeGreaterThan(0);
		expect(
			screen.getByText(/No Salary Profile covers 2026-10-01/)
		).toBeTruthy();
		// A salary blocker links to that employee's Salary Profile at this
		// month instead of trailing the corrective action as prose.
		expect(
			screen.getByRole('link', { name: 'Salary Profiles for Kabir Shah' })
		).toHaveAttribute(
			'href',
			'/admin/payroll/salary-profiles/12?date=2026-10-01'
		);
		expect(
			screen.queryByText(/Create a Salary Profile for Kabir Shah/)
		).toBeNull();
		// A blocker with no other destination keeps its action as the short line.
		expect(
			screen.getAllByText(/Generate a Payroll Slip for Tara Menon/).length
		).toBeGreaterThan(0);
		// Without a callback there is no button to click.
		expect(
			screen.queryByRole('button', {
				name: 'Generate Payroll Slip for Tara Menon',
			})
		).toBeNull();
		expect(screen.getByText(/Left Before Month/)).toBeTruthy();
	});

	it('shows draft blockers with their actions instead of a Generate button', () => {
		render(
			<PayrollRunRoster
				readiness={{
					...liveReadiness,
					blockers: [
						{
							employee_id: 13,
							employee_code: 'EMP-3',
							name: 'Tara Menon',
							pay_stream: 'contract',
							code: 'missing_attendance',
							message: 'No attendance record for 2026-10-12',
							action: 'Record attendance for the missing days.',
						},
						{
							employee_id: 13,
							employee_code: 'EMP-3',
							name: 'Tara Menon',
							pay_stream: 'contract',
							code: 'income_tax_evidence_missing',
							message: 'No income-tax evidence or explicit TDS decision',
							action: 'Record the TDS percentage on the Salary Profile.',
						},
					],
				}}
				monthLabel="October 2026"
				onGenerateSlip={vi.fn()}
			/>
		);

		expect(
			screen.getByText(/No attendance record for 2026-10-12/)
		).toBeTruthy();
		expect(
			screen.getByText('Record attendance for the missing days.')
		).toBeTruthy();
		expect(
			screen.getByText('Record the TDS percentage on the Salary Profile.')
		).toBeTruthy();
		expect(
			screen.queryByRole('button', {
				name: 'Generate Payroll Slip for Tara Menon',
			})
		).toBeNull();
	});

	it('offers a Generate slip button for a missing slip and calls back with the blocker', () => {
		const onGenerateSlip = vi.fn();
		render(
			<PayrollRunRoster
				readiness={liveReadiness}
				monthLabel="October 2026"
				onGenerateSlip={onGenerateSlip}
			/>
		);

		const button = screen.getByRole('button', {
			name: 'Generate Payroll Slip for Tara Menon',
		});
		expect(button.textContent).toBe('Generate slip');
		expect(
			screen.queryByText(
				/Generate a Payroll Slip for Tara Menon for this month\./
			)
		).toBeNull();
		// The salary blocker beside it keeps its Salary Profiles link.
		expect(
			screen.getByRole('link', { name: 'Salary Profiles for Kabir Shah' })
		).toBeTruthy();

		fireEvent.click(button);
		expect(onGenerateSlip).toHaveBeenCalledTimes(1);
		expect(onGenerateSlip.mock.calls[0][0]).toMatchObject({
			employee_id: 13,
			name: 'Tara Menon',
			code: 'missing_slip',
		});
	});

	it('offers a Regenerate slip button for a stale blocker and calls back with the blocker', () => {
		const onRegenerateSlip = vi.fn();
		render(
			<PayrollRunRoster
				readiness={{
					...liveReadiness,
					blockers: [
						{
							employee_id: 11,
							employee_code: 'EMP-1',
							name: 'Asha Rao',
							pay_stream: 'payroll',
							code: 'stale_draft',
							message: 'Saved draft is stale',
							action: 'Regenerate the Payroll Slip for Asha Rao.',
						},
					],
				}}
				monthLabel="October 2026"
				onRegenerateSlip={onRegenerateSlip}
			/>
		);

		const button = screen.getByRole('button', {
			name: 'Regenerate Payroll Slip for Asha Rao',
		});
		expect(button.textContent).toBe('Regenerate slip');
		expect(
			screen.queryByText(/Regenerate the Payroll Slip for Asha Rao\./)
		).toBeNull();

		fireEvent.click(button);
		expect(onRegenerateSlip).toHaveBeenCalledTimes(1);
		expect(onRegenerateSlip.mock.calls[0][0]).toMatchObject({
			employee_id: 11,
			name: 'Asha Rao',
			code: 'stale_draft',
		});
	});

	it('disables the Generate slip button while generate is disabled', () => {
		const onGenerateSlip = vi.fn();
		render(
			<PayrollRunRoster
				readiness={liveReadiness}
				monthLabel="October 2026"
				onGenerateSlip={onGenerateSlip}
				generateDisabled
			/>
		);
		expect(
			screen.getByRole('button', {
				name: 'Generate Payroll Slip for Tara Menon',
			})
		).toBeDisabled();
	});

	it('disables slip buttons for a frozen (locked) roster', () => {
		const taraBlockers =
			liveReadiness.roster?.members.find((member) => member.employee_id === 13)
				?.blockers ?? [];
		render(
			<PayrollRunRoster
				readiness={{
					...liveReadiness,
					basis: 'frozen',
					blockers: taraBlockers.map((b) => ({
						...b,
						employee_id: 13,
						employee_code: 'EMP-3',
						name: 'Tara Menon',
						pay_stream: 'contract' as const,
					})),
					roster: { ...liveReadiness.roster, basis: 'frozen' },
				}}
				monthLabel="October 2026"
				onGenerateSlip={vi.fn()}
			/>
		);
		expect(
			screen.getByRole('button', {
				name: 'Generate Payroll Slip for Tara Menon',
			})
		).toBeDisabled();
	});

	it('links a missing pay-basis blocker to Salary Profiles for that month', () => {
		render(
			<PayrollRunRoster
				readiness={{
					...liveReadiness,
					blockers: [
						{
							employee_id: 11,
							employee_code: 'EMP-1',
							name: 'Asha Rao',
							pay_stream: 'payroll',
							code: 'pay_basis_missing',
							message: 'Salary Profile 10 has no explicit Pay Basis',
							action:
								'Record Monthly earnings or an Hourly wage on Salary Profile 10 — payroll never infers pay from CTC.',
						},
					],
				}}
				monthLabel="October 2026"
			/>
		);

		expect(
			screen.getByText(
				/Asha Rao \(EMP-1\) — Salary Profile 10 has no explicit Pay Basis/
			)
		).toBeTruthy();
		expect(
			screen.getByRole('link', { name: 'Salary Profiles for Asha Rao' })
		).toHaveAttribute(
			'href',
			'/admin/payroll/salary-profiles/11?date=2026-10-01&stream=payroll'
		);
		expect(screen.queryByText(/payroll never infers pay from CTC/)).toBeNull();
	});

	it('presents a frozen roster as saved history, not live data', () => {
		const taraBlockers =
			liveReadiness.roster?.members.find((member) => member.employee_id === 13)
				?.blockers ?? [];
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
		expect(screen.getByText(/2026-11-01 09:00:00/)).toBeTruthy();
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
