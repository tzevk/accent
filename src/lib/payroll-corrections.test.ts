import { describe, expect, it } from 'vitest';
import {
	ADDITIONAL_SALARY_SETTLEMENT,
	additionalSalaryReviewReasons,
	additionalSalarySnapshot,
	additionalSalaryTotals,
	correctionNetEffect,
	correctionSettlement,
	correctionMonth,
	isOpenCorrectionMonth,
	nextCorrectionMonth,
	parseCorrectionAmount,
	pricedFromWithAdditionalSalaries,
} from '@/lib/payroll-corrections';
import { parsePricedFrom } from '@/lib/payroll-slip-provenance';

describe('Payroll Correction domain (#495)', () => {
	it('parses a signed component delta and refuses zero, signs and long decimals', () => {
		expect(parseCorrectionAmount('250.5')).toEqual({
			ok: true,
			amount: '250.50',
			value: 250.5,
		});
		expect(parseCorrectionAmount('-1000')).toEqual({
			ok: true,
			amount: '-1000.00',
			value: -1000,
		});
		expect(parseCorrectionAmount('0').ok).toBe(false);
		expect(parseCorrectionAmount('-0.00').ok).toBe(false);
		expect(parseCorrectionAmount('1.234').ok).toBe(false);
		expect(parseCorrectionAmount('+10').ok).toBe(false);
		expect(parseCorrectionAmount('').ok).toBe(false);
	});

	it('turns a component delta into a net-pay effect by component kind', () => {
		expect(correctionNetEffect('earning', '500.00')).toBe(500);
		expect(correctionNetEffect('earning', '-500.00')).toBe(-500);
		expect(correctionNetEffect('deduction', '-500.00')).toBe(500);
		expect(correctionNetEffect('deduction', '500.00')).toBe(-500);
	});

	it('moves month by month and normalises a short month value', () => {
		expect(correctionMonth('2026-08')).toBe('2026-08-01');
		expect(nextCorrectionMonth('2026-08')).toBe('2026-09-01');
		expect(nextCorrectionMonth('2026-12-01')).toBe('2027-01-01');
	});

	it('treats only a missing or draft run outside a financial close as open', () => {
		expect(isOpenCorrectionMonth({})).toBe(true);
		expect(isOpenCorrectionMonth({ has_run: true, run_status: 'draft' })).toBe(
			true
		);
		expect(
			isOpenCorrectionMonth({ has_run: true, run_status: 'processing' })
		).toBe(false);
		expect(
			isOpenCorrectionMonth({ has_run: true, run_status: 'finalized' })
		).toBe(false);
		expect(isOpenCorrectionMonth({ has_run: true, run_status: 'paid' })).toBe(
			false
		);
		expect(
			isOpenCorrectionMonth({
				has_run: true,
				run_status: 'draft',
				closed: true,
			})
		).toBe(false);
	});

	it('keeps a former or inactive Employee on finance settlement', () => {
		expect(
			correctionSettlement(
				{ status: 'active', exit_date: '2026-06-30' },
				'2026-07-01'
			)
		).toEqual({
			settlement_state: ADDITIONAL_SALARY_SETTLEMENT.FINANCE_SETTLEMENT,
			settlement_reason: 'former_employee',
		});
		expect(
			correctionSettlement(
				{ status: 'inactive', exit_date: null },
				'2026-07-01'
			)
		).toEqual({
			settlement_state: ADDITIONAL_SALARY_SETTLEMENT.FINANCE_SETTLEMENT,
			settlement_reason: 'inactive_employee',
		});
		expect(
			correctionSettlement({ status: 'active', isDelete: 1 }, '2026-07-01')
		).toEqual({
			settlement_state: ADDITIONAL_SALARY_SETTLEMENT.FINANCE_SETTLEMENT,
			settlement_reason: 'former_employee',
		});
	});

	it('keeps an Employee exiting inside the destination month on payroll', () => {
		expect(
			correctionSettlement(
				{ status: 'active', exit_date: '2026-08-20' },
				'2026-08-01'
			)
		).toEqual({
			settlement_state: ADDITIONAL_SALARY_SETTLEMENT.PAYROLL,
			settlement_reason: null,
		});
	});
});

describe('Additional Salary application math (#496)', () => {
	const line = (overrides = {}) => ({
		id: 1,
		payroll_correction_id: 10,
		employee_id: 7,
		employee_name: 'Asha Rao',
		employee_code: 'EMP007',
		destination_month: '2026-09-01',
		component: 'basic',
		component_kind: 'earning',
		amount: '500.00',
		currency: 'INR',
		status: 'reserved',
		settlement_state: 'payroll',
		settlement_reason: null,
		reserved_slip_id: 55,
		applied_slip_id: null,
		source_month: '2026-07-01',
		reason: 'Verified correction',
		...overrides,
	});

	it('adds an earning and subtracts a deduction exactly once', () => {
		const totals = additionalSalaryTotals(
			{
				total_earnings: '1000.00',
				total_deductions: '100.00',
				total_employer_contributions: '50.00',
			},
			[
				line({ amount: '500.00', component_kind: 'earning' }),
				line({ id: 2, amount: '-200.00', component_kind: 'deduction' }),
				line({ id: 3, amount: '-100.00', component_kind: 'earning' }),
			]
		);

		expect(totals).toEqual({
			total_earnings: 1400,
			total_deductions: -100,
			net_pay: 1500,
			employer_cost: 1450,
			additional_earnings: 400,
			additional_deductions: -200,
			net_effect: 600,
		});
	});

	it('keeps a recovery that exceeds the month negative instead of clamping it', () => {
		const totals = additionalSalaryTotals(
			{
				total_earnings: '300.00',
				total_deductions: '0.00',
				total_employer_contributions: '0.00',
			},
			[line({ amount: '-500.00' })]
		);
		expect(totals.total_earnings).toBe(-200);
		expect(totals.net_pay).toBe(-200);
	});

	it('records the priced lines in a stable snapshot and replaces the old set', () => {
		const lines = [
			line({ id: 9, amount: '250.00' }),
			line({ id: 4, amount: '-50.00', component_kind: 'deduction' }),
		];
		expect(additionalSalarySnapshot(lines)).toEqual([
			{
				additional_salary_id: 4,
				payroll_correction_id: 10,
				source_month: '2026-07-01',
				component: 'basic',
				component_kind: 'deduction',
				amount: '-50.00',
			},
			{
				additional_salary_id: 9,
				payroll_correction_id: 10,
				source_month: '2026-07-01',
				component: 'basic',
				component_kind: 'earning',
				amount: '250.00',
			},
		]);

		const recorded = parsePricedFrom(
			pricedFromWithAdditionalSalaries(
				JSON.stringify({ version: 1, pay_basis: null, salary: null }),
				lines
			)
		);
		expect(recorded?.additional_salaries).toHaveLength(2);
	});

	it('stales a new pending line, a lost line, and an inactive Employee', () => {
		const priced = parsePricedFrom(
			JSON.stringify({
				version: 1,
				pay_basis: null,
				salary: null,
				additional_salaries: additionalSalarySnapshot([line()]),
			})
		);
		const added = additionalSalaryReviewReasons(
			priced,
			[line(), line({ id: 2, amount: '100.00', status: 'pending' })],
			{ slipId: 55, employeeEligible: true }
		);
		expect(added.map((reason) => reason.code)).toEqual([
			'additional_salary_added',
		]);

		const lost = additionalSalaryReviewReasons(priced, [], {
			slipId: 55,
			employeeEligible: true,
		});
		expect(lost.map((reason) => reason.code)).toEqual([
			'additional_salary_unavailable',
		]);

		const inactive = additionalSalaryReviewReasons(priced, [line()], {
			slipId: 55,
			employeeEligible: false,
		});
		expect(inactive.map((reason) => reason.code)).toEqual([
			'additional_salary_unavailable',
			'additional_salary_employee_ineligible',
		]);
	});

	it('does not stale a line released back to pending after a refusal', () => {
		const released = line({ status: 'pending', reserved_slip_id: null });
		const priced = parsePricedFrom(
			JSON.stringify({
				version: 1,
				pay_basis: null,
				salary: null,
				additional_salaries: additionalSalarySnapshot([released]),
			})
		);
		expect(
			additionalSalaryReviewReasons(priced, [released], {
				slipId: 55,
				employeeEligible: true,
			})
		).toEqual([]);
	});
});
