import { describe, expect, it } from 'vitest';
import {
	MAX_SLIP_COMPONENT_AMOUNT,
	SLIP_LINE_COMPONENTS,
	parseSlipComponentAmount,
	recomputeSlipTotals,
	slipLineComponent,
} from './payroll-slip-lines';

/**
 * A draft Payroll Slip's line edit must move exactly one stored component and
 * the three totals that depend on it, using the money library. The set of
 * editable components is a closed list: a column nobody stores (loan or
 * advance recovery, folded into other_deductions) is refused by name rather
 * than silently edited on a table that has no such column.
 */
const slip = {
	basic: '30000.00',
	da: '5000.00',
	hra: '10000.00',
	conveyance: '1600.00',
	call_allowance: '1000.00',
	other_allowances: '2400.00',
	bonus: '0.00',
	incentive: '0.00',
	pf_employee: '1800.00',
	esic_employee: '0.00',
	pt: '200.00',
	mlwf: '0.00',
	retention: '0.00',
	lwf: '0.00',
	tds: '2000.00',
	other_deductions: '0.00',
	lop_deduction: '0.00',
	total_earnings: '50000.00',
	total_deductions: '4000.00',
	net_pay: '46000.00',
	total_employer_contributions: '2000.00',
	employer_cost: '52000.00',
};

describe('payroll slip line components', () => {
	it('lists the stored earning and deduction columns only', () => {
		const keys = SLIP_LINE_COMPONENTS.map((component) => component.key);
		expect(keys).toContain('basic');
		expect(keys).toContain('incentive');
		expect(keys).toContain('tds');
		expect(keys).toContain('lop_deduction');
		// Neither recovery is a stored slip column: both are folded into
		// other_deductions, so editing either separately would write nowhere.
		expect(keys).not.toContain('loan_recovery');
		expect(keys).not.toContain('advance_deduction');
		expect(slipLineComponent('basic')).toMatchObject({
			kind: 'earning',
			label: 'Basic',
		});
		expect(slipLineComponent('pf_employee')).toMatchObject({
			kind: 'deduction',
		});
		expect(slipLineComponent('loan_recovery')).toBeNull();
	});

	it('parses a valid amount to two decimal places', () => {
		expect(parseSlipComponentAmount('1234.5')).toEqual({
			ok: true,
			amount: '1234.50',
			value: 1234.5,
		});
		expect(parseSlipComponentAmount(0)).toMatchObject({
			ok: true,
			amount: '0.00',
		});
		expect(parseSlipComponentAmount(` ${MAX_SLIP_COMPONENT_AMOUNT} `)).toMatchObject(
			{ ok: true }
		);
	});

	it.each([
		[''],
		['   '],
		['abc'],
		['-1'],
		['1e3'],
		['1.234'],
		['99999999999.99'],
		[Number.NaN],
		[Number.POSITIVE_INFINITY],
	])('rejects an invalid amount %s', (value) => {
		const parsed = parseSlipComponentAmount(value);
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.error).toMatch(/amount/i);
	});

	it('recomputes an earning edit into earnings, net pay and employer cost', () => {
		const change = recomputeSlipTotals(slip, 'bonus', '5000');

		expect(change.component).toMatchObject({ key: 'bonus', kind: 'earning' });
		expect(change.after).toEqual({
			amount: 5000,
			total_earnings: 55000,
			total_deductions: 4000,
			net_pay: 51000,
			total_employer_contributions: 2000,
			employer_cost: 57000,
		});
		expect(change.before).toEqual({
			amount: 0,
			total_earnings: 50000,
			total_deductions: 4000,
			net_pay: 46000,
			total_employer_contributions: 2000,
			employer_cost: 52000,
		});
	});

	it('recomputes a deduction edit without moving employer cost', () => {
		const change = recomputeSlipTotals(slip, 'pt', '300.50');

		expect(change.after).toMatchObject({
			amount: 300.5,
			total_earnings: 50000,
			total_deductions: 4100.5,
			net_pay: 45899.5,
			employer_cost: 52000,
		});
	});

	it('counts LOP as a deduction and the folded recoveries exactly once', () => {
		const withLop = { ...slip, lop_deduction: '500.00', other_deductions: '900.00' };

		const change = recomputeSlipTotals(withLop, 'other_deductions', '1200');

		// 1800 PF + 200 PT + 2000 TDS + 1200 other + 500 LOP. The loan and
		// advance recovery are inside other_deductions at generation; they are
		// not separate rows here and must not be added again.
		expect(change.after.total_deductions).toBe(5700);
		expect(change.after.net_pay).toBe(44300);
	});

	it('refuses an unknown component and a non-finite stored value', () => {
		expect(() => recomputeSlipTotals(slip, 'loan_recovery', '100')).toThrow(
			/loan_recovery/
		);
		expect(() =>
			recomputeSlipTotals({ ...slip, basic: 'not-money' }, 'bonus', '100')
		).toThrow(/basic/i);
	});
});
