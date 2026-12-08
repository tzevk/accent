import { describe, expect, it } from 'vitest';
import {
	ADDITIONAL_SALARY_SETTLEMENT,
	correctionNetEffect,
	correctionSettlement,
	correctionMonth,
	isOpenCorrectionMonth,
	nextCorrectionMonth,
	parseCorrectionAmount,
} from '@/lib/payroll-corrections';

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
