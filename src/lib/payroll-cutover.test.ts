import { describe, expect, it } from 'vitest';
import {
	addPayrollMonths,
	cutoverApplies,
	loadPayrollCutover,
	normalizePayrollCutoverMonth,
	payrollPricingRule,
	reviewPayrollCutoverMonth,
	savePayrollCutover,
	type PayrollCutoverDb,
} from './payroll-cutover';

interface FakeState {
	cutover: Record<string, unknown> | null;
	runs: Array<{ year: number; month: number; status?: string }>;
	slips: string[];
	closedMonths: string[];
	updates: Array<{ sql: string; params: unknown[] }>;
	history: Array<{ sql: string; params: unknown[] }>;
}

function fakeState(overrides: Partial<FakeState> = {}): FakeState {
	return {
		cutover: {
			cutover_month: null,
			reviewed_by: null,
			reviewed_at: null,
			reason: null,
		},
		runs: [],
		slips: [],
		closedMonths: [],
		updates: [],
		history: [],
		...overrides,
	};
}

function fakeDb(state: FakeState): PayrollCutoverDb {
	return {
		execute: async (sql, params = []) => {
			const text = String(sql);
			if (text.includes('FROM payroll_cutover_history')) {
				return [state.history, undefined];
			}
			if (text.includes('FROM payroll_cutover')) {
				return [state.cutover ? [state.cutover] : [], undefined];
			}
			if (text.includes('UPDATE payroll_cutover')) {
				state.updates.push({ sql: text, params: [...params] });
				state.cutover = {
					cutover_month: params[0] ?? null,
					reviewed_by: params[1] ?? null,
					reviewed_at: params[2] ?? null,
					reason: params[3] ?? null,
				};
				return [{ affectedRows: 1 }, undefined];
			}
			if (text.includes('INSERT INTO payroll_cutover_history')) {
				state.history.push({ sql: text, params: [...params] });
				return [{ affectedRows: 1 }, undefined];
			}
			if (text.includes('FROM financial_close_snapshots')) {
				const month = String(params[0]);
				return [
					state.closedMonths.includes(month) ? [{ closed: 1 }] : [],
					undefined,
				];
			}
			if (text.includes('COUNT(*)')) {
				const month = String(params[0]);
				return [
					[{ total: state.slips.filter((slip) => slip === month).length }],
					undefined,
				];
			}
			if (text.includes('FROM payroll_slips')) {
				const ordered = [...state.slips].sort();
				if (text.includes('ORDER BY month DESC')) {
					const latest = ordered[ordered.length - 1];
					return [latest ? [{ month: latest }] : [], undefined];
				}
				const boundary = String(params[0]);
				const after = ordered.find((slip) => slip >= boundary);
				return [after ? [{ month: after }] : [], undefined];
			}
			if (text.includes('FROM payroll_runs')) {
				const sorted = [...state.runs].sort(
					(left, right) => left.year - right.year || left.month - right.month
				);
				if (text.includes('WHERE month = ? AND year = ?')) {
					const month = Number(params[0]);
					const year = Number(params[1]);
					const found = sorted.find(
						(run) => run.month === month && run.year === year
					);
					return [found ? [found] : [], undefined];
				}
				if (text.includes('ORDER BY year DESC')) {
					const latest = sorted[sorted.length - 1];
					return [latest ? [latest] : [], undefined];
				}
				const year = Number(params[0]);
				const month = Number(params[2]);
				const found = sorted.find(
					(run) => run.year > year || (run.year === year && run.month >= month)
				);
				return [found ? [found] : [], undefined];
			}
			throw new Error(`unexpected SQL: ${text.slice(0, 100)}`);
		},
	};
}

describe('payroll cutover month normalization', () => {
	it('accepts YYYY-MM and YYYY-MM-01 and normalizes to the first day', () => {
		expect(normalizePayrollCutoverMonth('2026-12')).toBe('2026-12-01');
		expect(normalizePayrollCutoverMonth(' 2026-12-01 ')).toBe('2026-12-01');
		expect(normalizePayrollCutoverMonth(null)).toBeNull();
		expect(normalizePayrollCutoverMonth('')).toBeNull();
	});

	it('rejects a non-month instead of silently ignoring it', () => {
		expect(() => normalizePayrollCutoverMonth('2026-13')).toThrow();
		expect(() => normalizePayrollCutoverMonth('2026-12-02')).toThrow();
		expect(() => normalizePayrollCutoverMonth('December')).toThrow();
	});

	it('adds months across a year boundary', () => {
		expect(addPayrollMonths('2026-12-01', 1)).toBe('2027-01-01');
		expect(addPayrollMonths('2026-01-01', -1)).toBe('2025-12-01');
	});
});

describe('payroll cutover applicability', () => {
	it('applies inclusively from the cutover month and never when unset', () => {
		expect(cutoverApplies('2026-12-01', '2026-11-01')).toBe(false);
		expect(cutoverApplies('2026-12-01', '2026-12-01')).toBe(true);
		expect(cutoverApplies('2026-12-01', '2027-01-01')).toBe(true);
		expect(cutoverApplies(null, '2027-01-01')).toBe(false);
		expect(payrollPricingRule(null, '2027-01-01')).toBe('legacy');
		expect(payrollPricingRule('2026-12-01', '2026-12-01')).toBe('agreed');
	});
});

describe('loadPayrollCutover', () => {
	it('maps the stored boundary, reviewer, and reason', async () => {
		const db = fakeDb(
			fakeState({
				cutover: {
					cutover_month: '2026-12-01',
					reviewed_by: 9,
					reviewed_at: '2026-12-08 10:00:00',
					reason: 'Board-approved start',
				},
			})
		);

		await expect(loadPayrollCutover(db)).resolves.toEqual({
			configured: true,
			month: '2026-12-01',
			reviewed_by: 9,
			reviewed_at: '2026-12-08 10:00:00',
			reason: 'Board-approved start',
		});
	});

	it('reads an unset boundary as the new rules being off', async () => {
		await expect(
			loadPayrollCutover(fakeDb(fakeState()))
		).resolves.toMatchObject({
			configured: false,
			month: null,
		});
	});

	it('fails instead of guessing when the singleton row is missing', async () => {
		await expect(
			loadPayrollCutover(fakeDb(fakeState({ cutover: null })))
		).rejects.toThrow(/not initialized/i);
	});
});

describe('reviewPayrollCutoverMonth', () => {
	it('accepts a month with no run, slips, close, or later history', async () => {
		const review = await reviewPayrollCutoverMonth(
			fakeDb(fakeState()),
			'2026-12-01'
		);

		expect(review).toMatchObject({ ok: true, month: '2026-12-01' });
		expect(review.blockers).toEqual([]);
	});

	it('names a month that already has a Payroll Run', async () => {
		const review = await reviewPayrollCutoverMonth(
			fakeDb(fakeState({ runs: [{ year: 2026, month: 12, status: 'draft' }] })),
			'2026-12-01'
		);

		expect(review.ok).toBe(false);
		expect(review.blockers[0]).toMatchObject({
			code: 'payroll_cutover_month_used',
		});
		expect(review.blockers[0].message).toContain('2026-12');
	});

	it('names a month that already has Payroll Slips without a run', async () => {
		const review = await reviewPayrollCutoverMonth(
			fakeDb(fakeState({ slips: ['2026-12-01'] })),
			'2026-12-01'
		);

		expect(review.blockers.map((blocker) => blocker.code)).toContain(
			'payroll_cutover_month_has_slips'
		);
	});

	it('refuses a financially closed month using the ledger YYYY-MM key', async () => {
		// `financial_close_snapshots.month` is CHAR(7); a YYYY-MM-01 bind would
		// never match a real closed month.
		const review = await reviewPayrollCutoverMonth(
			fakeDb(fakeState({ closedMonths: ['2026-12'] })),
			'2026-12-01'
		);

		expect(review.blockers.map((blocker) => blocker.code)).toContain(
			'payroll_cutover_month_closed'
		);
	});

	it('does not treat another month close as this candidate being closed', async () => {
		const review = await reviewPayrollCutoverMonth(
			fakeDb(fakeState({ closedMonths: ['2026-11'] })),
			'2026-12-01'
		);

		expect(review.blockers.map((blocker) => blocker.code)).not.toContain(
			'payroll_cutover_month_closed'
		);
	});

	it('refuses a month before later payroll history', async () => {
		const review = await reviewPayrollCutoverMonth(
			fakeDb(fakeState({ runs: [{ year: 2027, month: 1 }] })),
			'2026-12-01'
		);

		expect(review.ok).toBe(false);
		expect(review.blockers.map((blocker) => blocker.code)).toContain(
			'payroll_cutover_later_history'
		);
		expect(review.usage_after).toEqual({
			month: '2027-01-01',
			source: 'run',
		});
	});
});

describe('savePayrollCutover', () => {
	it('requires a reason before writing', async () => {
		const state = fakeState();
		const result = await savePayrollCutover(fakeDb(state), {
			month: '2026-12-01',
			reason: '   ',
			actorId: 9,
		});

		expect(result).toMatchObject({
			ok: false,
			status: 422,
			code: 'payroll_cutover_reason_required',
		});
		expect(state.updates).toHaveLength(0);
		expect(state.history).toHaveLength(0);
	});

	it('stores the boundary, reviewer, and append-only history', async () => {
		const state = fakeState();
		const result = await savePayrollCutover(fakeDb(state), {
			month: '2026-12-01',
			reason: 'First month under reviewed agreements',
			actorId: 9,
			now: new Date('2026-12-08T10:00:00Z'),
		});

		expect(result).toMatchObject({
			ok: true,
			changed: true,
			settings: {
				configured: true,
				month: '2026-12-01',
				reviewed_by: 9,
				reviewed_at: '2026-12-08 10:00:00',
			},
		});
		expect(state.updates[0].params).toEqual([
			'2026-12-01',
			9,
			'2026-12-08 10:00:00',
			'First month under reviewed agreements',
		]);
		expect(state.history[0].params).toEqual([
			null,
			'2026-12-01',
			'First month under reviewed agreements',
			9,
			'2026-12-08 10:00:00',
		]);
	});

	it('refuses a used month and writes nothing', async () => {
		const state = fakeState({ runs: [{ year: 2026, month: 12 }] });
		const result = await savePayrollCutover(fakeDb(state), {
			month: '2026-12-01',
			reason: 'Try a used month',
			actorId: 9,
		});

		expect(result).toMatchObject({
			ok: false,
			status: 409,
			code: 'payroll_cutover_refused',
		});
		expect(result.review?.blockers.map((blocker) => blocker.code)).toContain(
			'payroll_cutover_month_used'
		);
		expect(state.updates).toHaveLength(0);
		expect(state.history).toHaveLength(0);
	});

	it('treats the same month as a no-op review', async () => {
		const state = fakeState({
			cutover: {
				cutover_month: '2026-12-01',
				reviewed_by: 9,
				reviewed_at: '2026-12-08 10:00:00',
				reason: 'Already set',
			},
			runs: [{ year: 2026, month: 12 }],
		});
		const result = await savePayrollCutover(fakeDb(state), {
			month: '2026-12-01',
			reason: 'Repeated',
			actorId: 9,
		});

		expect(result).toMatchObject({ ok: true, changed: false });
		expect(state.updates).toHaveLength(0);
		expect(state.history).toHaveLength(0);
	});

	it('clears an unused boundary and records the review', async () => {
		const state = fakeState({
			cutover: {
				cutover_month: '2026-12-01',
				reviewed_by: 9,
				reviewed_at: '2026-12-08 10:00:00',
				reason: 'Set',
			},
		});
		const result = await savePayrollCutover(fakeDb(state), {
			month: null,
			reason: 'Revert before payroll starts',
			actorId: 9,
			now: new Date('2026-12-09T10:00:00Z'),
		});

		expect(result).toMatchObject({
			ok: true,
			changed: true,
			settings: { configured: false, month: null },
		});
		expect(state.updates[0].params).toEqual([
			9,
			'2026-12-09 10:00:00',
			'Revert before payroll starts',
		]);
		expect(state.history[0].params).toEqual([
			'2026-12-01',
			null,
			'Revert before payroll starts',
			9,
			'2026-12-09 10:00:00',
		]);
	});

	it.each([null, '2027-01-01'])(
		'refuses to change a used boundary to %s',
		async (month) => {
			const state = fakeState({
				cutover: {
					cutover_month: '2026-12-01',
					reviewed_by: 9,
					reviewed_at: '2026-12-08 10:00:00',
					reason: 'Set',
				},
				runs: [{ year: 2026, month: 12 }],
			});
			const result = await savePayrollCutover(fakeDb(state), {
				month,
				reason: 'Too late',
				actorId: 9,
			});

			expect(result).toMatchObject({
				ok: false,
				status: 409,
				code: 'payroll_cutover_in_use',
				settings: { month: '2026-12-01' },
			});
			expect(state.updates).toHaveLength(0);
			expect(state.history).toHaveLength(0);
		}
	);
});
