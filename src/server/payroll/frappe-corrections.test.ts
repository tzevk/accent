import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
	consumeFrappePayrollCorrections,
	detachConsumedFrappePayrollCorrections,
	FrappePayrollCorrectionError,
	listPendingFrappePayrollCorrections,
	loadFrappePayrollCorrectionSourceSlipIds,
	loadPendingFrappePayrollCorrections,
	recordFrappePayrollCorrection,
} from './frappe-corrections';

type Row = Record<string, unknown>;

interface FakeState {
	canonicalRows: Row[];
	storedRow: Row | null;
	slipRow: Row | null;
	runStatus: string | null;
	targetSlipExists: boolean;
	exitDate: string | null;
	corrections: Row[];
	nextCorrectionId: number;
	auditInserts: number;
	slipUpdates: number;
	lastCorrectionInsert: unknown[] | null;
	consumeForceZero: boolean;
	detachAffectedOverride: number | null;
	correctionSelects: number;
}

const MONTHLY_TERMS = {
	basis: 'monthly',
	components: [
		{ name: 'Basic', abbreviation: 'BASIC', type: 'earning', amount: 30000 },
		{
			name: 'Provident Fund',
			abbreviation: 'PF',
			type: 'deduction',
			amount: 3600,
		},
	],
};

const SNAPSHOT = {
	version: 1,
	basis: 'monthly',
	profileId: 42,
	earnings: [
		{
			name: 'Basic',
			abbreviation: 'BASIC',
			amount: 30000,
			defaultAmount: 30000,
			excludeFromTotal: false,
			taxable: true,
		},
		{
			name: 'Bonus',
			abbreviation: 'BONUS',
			amount: 2000,
			defaultAmount: 2000,
			excludeFromTotal: false,
			taxable: true,
		},
	],
	deductions: [
		{
			name: 'Provident Fund',
			abbreviation: 'PF',
			amount: 3600,
			defaultAmount: 3600,
			excludeFromTotal: false,
			taxable: false,
		},
	],
	employerContributions: [
		{
			name: 'Employer Provident Fund',
			abbreviation: 'EPF',
			amount: 3600,
			defaultAmount: 3600,
			excludeFromTotal: false,
			taxable: false,
		},
	],
};

function canonicalRow(overrides: Row = {}): Row {
	return {
		id: 42,
		employee_id: 7,
		effective_from: '2024-01-01',
		effective_to: null,
		is_active: 1,
		cancelled_at: null,
		updated_at: '2026-11-01 08:00:00',
		salary_type: 'monthly',
		employer_cost: '30000.00',
		std_hours_per_day: '8.0',
		std_working_days: 26,
		other_allowances: '0.00',
		is_manual_override: 0,
		pf_applicable: 1,
		esic_applicable: 0,
		pt_applicable: 0,
		mlwf_applicable: 0,
		retention_applicable: 0,
		bonus_applicable: 0,
		monthly_bonus: 0,
		incentive_applicable: 0,
		insurance_applicable: 0,
		loan_active: 0,
		advance_active: 0,
		tds_percentage: null,
		...overrides,
	};
}

function storedRow(overrides: Row = {}): Row {
	return {
		profile_id: 42,
		terms: JSON.stringify(MONTHLY_TERMS),
		canonical_updated_at: '2026-11-01 08:00:00',
		...overrides,
	};
}

function slipRow(overrides: Row = {}): Row {
	return {
		id: 101,
		employee_id: 7,
		month: '2026-01-01',
		payment_status: 'paid',
		frappe_snapshot: JSON.stringify(SNAPSHOT),
		...overrides,
	};
}

function correctionRow(overrides: Row = {}): Row {
	return {
		id: 55,
		employee_id: 7,
		source_slip_id: 101,
		source_month: '2026-01-01',
		component_name: 'Basic',
		component_abbreviation: 'BASIC',
		component_type: 'earning',
		component_taxable: 1,
		amount: '500.00',
		target_month: '2026-03-01',
		status: 'pending',
		idempotency_key: 'seed-key-55',
		payload_hash: 'a'.repeat(64),
		reason: 'Seeded correction',
		recorded_by: 9,
		recorded_at: '2026-02-10 09:00:00',
		consumed_by_slip_id: null,
		consumed_at: null,
		...overrides,
	};
}

interface FakeDb {
	execute: (sql: string, params?: unknown[]) => Promise<[unknown, unknown]>;
}

function makeFakeDb(state: FakeState): FakeDb {
	return {
		execute: vi.fn(
			async (
				sql: string,
				params: unknown[] = []
			): Promise<[unknown, unknown]> => {
				if (sql.includes('INSERT INTO payroll_audit_logs')) {
					state.auditInserts += 1;
					return [{ affectedRows: 1 }, []];
				}
				if (sql.includes('UPDATE payroll_slips')) {
					state.slipUpdates += 1;
					return [{ affectedRows: 1 }, []];
				}
				if (sql.includes('INSERT INTO frappe_payroll_corrections')) {
					state.lastCorrectionInsert = params;
					const row = correctionRow({
						id: state.nextCorrectionId,
						employee_id: params[0],
						source_slip_id: params[1],
						source_month: params[2],
						component_name: params[3],
						component_abbreviation: params[4],
						component_type: params[5],
						component_taxable: params[6],
						amount: params[7],
						target_month: params[8],
						status: params[9],
						idempotency_key: params[10],
						payload_hash: params[11],
						reason: params[12],
						recorded_by: params[13],
					});
					state.nextCorrectionId += 1;
					state.corrections.push(row);
					return [{ affectedRows: 1, insertId: row.id }, []];
				}
				if (sql.includes('UPDATE frappe_payroll_corrections')) {
					if (sql.includes("SET status = 'consumed'")) {
						if (state.consumeForceZero) return [{ affectedRows: 0 }, []];
						const [slipId, correctionId, employeeId, targetMonth] = params;
						const row = state.corrections.find((r) => r.id === correctionId);
						if (
							!row ||
							row.status !== 'pending' ||
							row.employee_id !== employeeId ||
							row.target_month !== targetMonth
						) {
							return [{ affectedRows: 0 }, []];
						}
						row.status = 'consumed';
						row.consumed_by_slip_id = slipId;
						row.consumed_at = '2026-03-31 10:00:00';
						return [{ affectedRows: 1 }, []];
					}
					// Detach update.
					const [slipId] = params;
					const attached = state.corrections.filter(
						(r) => r.consumed_by_slip_id === slipId && r.status === 'consumed'
					);
					for (const row of attached) {
						row.status = 'pending';
						row.consumed_by_slip_id = null;
						row.consumed_at = null;
					}
					return [
						{
							affectedRows: state.detachAffectedOverride ?? attached.length,
						},
						[],
					];
				}
				if (sql.includes('FROM frappe_payroll_corrections')) {
					state.correctionSelects += 1;
					if (sql.includes('WHERE idempotency_key')) {
						return [
							state.corrections.filter((r) => r.idempotency_key === params[0]),
							[],
						];
					}
					if (sql.includes('WHERE consumed_by_slip_id')) {
						return [
							state.corrections.filter(
								(r) =>
									r.consumed_by_slip_id === params[0] && r.status === 'consumed'
							),
							[],
						];
					}
					if (sql.includes('WHERE source_slip_id IN')) {
						const ids = params as number[];
						const refs = [
							...new Set(
								state.corrections
									.filter((r) => ids.includes(Number(r.source_slip_id)))
									.map((r) => Number(r.source_slip_id))
							),
						]
							.sort((a, b) => a - b)
							.map((id) => ({ source_slip_id: id }));
						return [refs, []];
					}
					if (sql.includes('WHERE employee_id IN')) {
						const targetMonth = params[params.length - 1];
						const ids = params.slice(0, -1);
						return [
							state.corrections.filter(
								(r) =>
									ids.includes(r.employee_id) &&
									r.target_month === targetMonth &&
									r.status === 'pending'
							),
							[],
						];
					}
					return [state.corrections.filter((r) => r.id === params[0]), []];
				}
				if (sql.includes('FROM employee_salary_timelines')) {
					return [[{ employee_id: 7, version: 2 }], []];
				}
				if (sql.includes('FROM employees') && sql.includes('exit_date')) {
					return [[{ exit_date: state.exitDate }], []];
				}
				if (sql.includes('FROM employees')) {
					return [
						[
							{
								id: 7,
								joining_date: '2024-01-01',
								hire_date: null,
								isDelete: 0,
							},
						],
						[],
					];
				}
				if (sql.includes('FROM employee_salary_profile')) {
					return [state.canonicalRows, []];
				}
				if (sql.includes('FROM frappe_salary_profiles')) {
					return [state.storedRow ? [state.storedRow] : [], []];
				}
				if (sql.includes('FROM payroll_runs')) {
					return [state.runStatus ? [{ status: state.runStatus }] : [], []];
				}
				if (sql.includes('FROM payroll_slips')) {
					if (sql.includes('FOR UPDATE')) {
						return [state.slipRow ? [state.slipRow] : [], []];
					}
					return [state.targetSlipExists ? [{ id: 202 }] : [], []];
				}
				return [[], []];
			}
		),
	};
}

let state: FakeState;
let fakeDb: FakeDb;

function baseInput(overrides: Record<string, unknown> = {}) {
	return {
		employeeId: 7,
		sourceSlipId: 101,
		componentName: 'Basic',
		amount: 500,
		targetMonth: '2026-03',
		reason: 'Basic was underpaid for January',
		idempotencyKey: 'correction-001',
		...overrides,
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	state = {
		canonicalRows: [canonicalRow()],
		storedRow: storedRow(),
		slipRow: slipRow(),
		runStatus: null,
		targetSlipExists: false,
		exitDate: null,
		corrections: [],
		nextCorrectionId: 900,
		auditInserts: 0,
		slipUpdates: 0,
		lastCorrectionInsert: null,
		consumeForceZero: false,
		detachAffectedOverride: null,
		correctionSelects: 0,
	};
	fakeDb = makeFakeDb(state);
});

describe('recordFrappePayrollCorrection', () => {
	it('records a pending earning correction against the paid snapshot component', async () => {
		const result = await recordFrappePayrollCorrection(fakeDb, baseInput(), 9);
		expect(result.replayed).toBe(false);
		expect(result.correction).toMatchObject({
			employee_id: 7,
			source_slip_id: 101,
			source_month: '2026-01-01',
			component_name: 'Basic',
			component_abbreviation: 'BASIC',
			component_type: 'earning',
			component_taxable: true,
			amount: 500,
			target_month: '2026-03-01',
			status: 'pending',
			recorded_by: 9,
		});
		expect(state.lastCorrectionInsert).toMatchObject({
			7: '500.00',
		});
		expect(state.auditInserts).toBe(1);
		// The original slip is never edited.
		expect(state.slipUpdates).toBe(0);
	});

	it('records a negative deduction recovery with its signed amount', async () => {
		state.slipRow = slipRow({
			frappe_snapshot: {
				...SNAPSHOT,
				deductions: [
					{
						name: 'Loan Recovery',
						abbreviation: 'LOAN',
						amount: 1200.5,
						taxable: false,
					},
				],
			},
		});
		const result = await recordFrappePayrollCorrection(
			fakeDb,
			baseInput({
				componentName: 'Loan Recovery',
				amount: '-1200.5',
				idempotencyKey: 'correction-loan',
			}),
			9
		);
		expect(result.correction.component_type).toBe('deduction');
		expect(result.correction.component_taxable).toBe(false);
		expect(result.correction.amount).toBe(-1200.5);
		expect(state.lastCorrectionInsert?.[7]).toBe('-1200.50');
	});

	it('does not bypass statutory period reconciliation with a correction against Provident Fund', async () => {
		await expect(
			recordFrappePayrollCorrection(
				fakeDb,
				baseInput({ componentName: 'Provident Fund' }),
				9
			)
		).rejects.toMatchObject({ code: 'component_not_correctable', status: 422 });
		expect(state.corrections).toHaveLength(0);
	});

	it('refuses a supplied component_type that disagrees with the snapshot', async () => {
		await expect(
			recordFrappePayrollCorrection(
				fakeDb,
				baseInput({ componentType: 'deduction' }),
				9
			)
		).rejects.toMatchObject({
			code: 'component_mismatch',
			status: 409,
		});
		expect(state.corrections).toHaveLength(0);
	});

	it('replays the same key and payload without inserting or re-auditing', async () => {
		const first = await recordFrappePayrollCorrection(fakeDb, baseInput(), 9);
		const second = await recordFrappePayrollCorrection(fakeDb, baseInput(), 9);
		expect(second.replayed).toBe(true);
		expect(second.correction.id).toBe(first.correction.id);
		expect(state.corrections).toHaveLength(1);
		expect(state.auditInserts).toBe(1);
	});

	it('conflicts when the key is reused with a different payload', async () => {
		await recordFrappePayrollCorrection(fakeDb, baseInput(), 9);
		await expect(
			recordFrappePayrollCorrection(fakeDb, baseInput({ amount: 600 }), 9)
		).rejects.toMatchObject({
			code: 'idempotency_conflict',
			status: 409,
		});
		expect(state.corrections).toHaveLength(1);
	});

	it('replay check precedes the locked-target refusal', async () => {
		const first = await recordFrappePayrollCorrection(fakeDb, baseInput(), 9);
		state.runStatus = 'finalized';
		const replay = await recordFrappePayrollCorrection(fakeDb, baseInput(), 9);
		expect(replay.replayed).toBe(true);
		expect(replay.correction.id).toBe(first.correction.id);
	});

	it('refuses an unpaid source slip', async () => {
		state.slipRow = slipRow({ payment_status: 'pending' });
		await expect(
			recordFrappePayrollCorrection(fakeDb, baseInput(), 9)
		).rejects.toMatchObject({ code: 'slip_not_paid', status: 409 });
		expect(state.corrections).toHaveLength(0);
	});

	it('refuses a legacy slip without a Frappe snapshot', async () => {
		state.slipRow = slipRow({ frappe_snapshot: null });
		await expect(
			recordFrappePayrollCorrection(fakeDb, baseInput(), 9)
		).rejects.toMatchObject({
			code: 'slip_not_frappe_priced',
			status: 422,
		});
		expect(state.corrections).toHaveLength(0);
	});

	it('refuses a slip belonging to another employee', async () => {
		state.slipRow = slipRow({ employee_id: 8 });
		await expect(
			recordFrappePayrollCorrection(fakeDb, baseInput(), 9)
		).rejects.toMatchObject({
			code: 'employee_mismatch',
			status: 409,
		});
	});

	it('refuses an unknown component and an employer contribution', async () => {
		await expect(
			recordFrappePayrollCorrection(
				fakeDb,
				baseInput({ componentName: 'Travel Allowance' }),
				9
			)
		).rejects.toMatchObject({
			code: 'component_not_found',
			status: 422,
		});
		await expect(
			recordFrappePayrollCorrection(
				fakeDb,
				baseInput({ componentName: 'Employer Provident Fund' }),
				9
			)
		).rejects.toMatchObject({
			code: 'component_not_found',
			status: 422,
		});
		expect(state.corrections).toHaveLength(0);
	});

	it('refuses excluded-from-total and additional-salary snapshot rows', async () => {
		state.slipRow = slipRow({
			frappe_snapshot: JSON.stringify({
				...SNAPSHOT,
				earnings: [
					{
						name: 'Ghost',
						abbreviation: 'GHOST',
						amount: 1,
						defaultAmount: 1,
						excludeFromTotal: true,
						taxable: true,
					},
					{
						name: 'Old Arrear',
						abbreviation: 'ARR',
						amount: 1,
						defaultAmount: 1,
						excludeFromTotal: false,
						taxable: true,
						additionalSalary: 77,
					},
				],
			}),
		});
		for (const [index, componentName] of ['Ghost', 'Old Arrear'].entries()) {
			await expect(
				recordFrappePayrollCorrection(
					fakeDb,
					baseInput({
						componentName,
						idempotencyKey: `key-${index}`,
					}),
					9
				)
			).rejects.toMatchObject({
				code: 'component_not_correctable',
				status: 422,
			});
		}
		expect(state.corrections).toHaveLength(0);
	});

	it('refuses a target month that is not later than the source month', async () => {
		await expect(
			recordFrappePayrollCorrection(
				fakeDb,
				baseInput({ targetMonth: '2026-01' }),
				9
			)
		).rejects.toMatchObject({
			code: 'invalid_target_month',
			status: 422,
		});
	});

	it('refuses zero and non-decimal amounts and blank audit fields', async () => {
		for (const overrides of [
			{ amount: '0.00' },
			{ amount: 'abc' },
			{ reason: '  ' },
			{ idempotencyKey: 'has space' },
			{ componentName: '' },
		]) {
			await expect(
				recordFrappePayrollCorrection(fakeDb, baseInput(overrides), 9)
			).rejects.toMatchObject({ code: 'invalid_input', status: 400 });
		}
		expect(state.corrections).toHaveLength(0);
	});

	it('refuses recording into a finalized target run', async () => {
		state.runStatus = 'finalized';
		await expect(
			recordFrappePayrollCorrection(fakeDb, baseInput(), 9)
		).rejects.toMatchObject({ code: 'month_locked', status: 409 });
		expect(state.corrections).toHaveLength(0);
	});

	it('refuses recording after the target slip exists', async () => {
		state.targetSlipExists = true;
		await expect(
			recordFrappePayrollCorrection(fakeDb, baseInput(), 9)
		).rejects.toMatchObject({ code: 'slip_exists', status: 409 });
		expect(state.corrections).toHaveLength(0);
	});

	it('derives terms from the canonical profile when no review exists', async () => {
		state.storedRow = storedRow({ terms: null });
		const result = await recordFrappePayrollCorrection(fakeDb, baseInput(), 9);
		expect(result.correction.status).toBe('pending');
	});

	it('falls back to the canonical profile when a review is stale', async () => {
		state.storedRow = storedRow({
			canonical_updated_at: '2026-10-01 08:00:00',
		});
		const result = await recordFrappePayrollCorrection(fakeDb, baseInput(), 9);
		expect(result.correction.status).toBe('pending');
	});

	it('refuses when no canonical agreement covers the target month', async () => {
		state.canonicalRows = [canonicalRow({ effective_to: '2026-02-28' })];
		await expect(
			recordFrappePayrollCorrection(fakeDb, baseInput(), 9)
		).rejects.toMatchObject({
			code: 'agreement_not_covering',
			status: 422,
		});
		expect(state.corrections).toHaveLength(0);
	});

	it('records a former employee as pending_former_employee without terms', async () => {
		state.exitDate = '2026-01-31';
		state.storedRow = storedRow({ terms: null });
		const result = await recordFrappePayrollCorrection(fakeDb, baseInput(), 9);
		expect(result.correction.status).toBe('pending_former_employee');
		expect(state.auditInserts).toBe(1);
	});

	it('blocks when the target profile has no usable monthly CTC even for a partial-month exit', async () => {
		state.exitDate = '2026-03-15';
		state.storedRow = storedRow({ terms: null });
		state.canonicalRows = [
			canonicalRow({ employer_cost: null, gross_salary: null, gross: null }),
		];
		await expect(
			recordFrappePayrollCorrection(fakeDb, baseInput(), 9)
		).rejects.toMatchObject({ code: 'terms_invalid', status: 422 });
		expect(state.corrections).toHaveLength(0);
	});
});

describe('pending reads', () => {
	it('listPending returns only pending lines for the employee and month', async () => {
		state.corrections = [
			correctionRow({ id: 1 }),
			correctionRow({ id: 2, status: 'consumed', consumed_by_slip_id: 202 }),
			correctionRow({ id: 3, status: 'pending_former_employee' }),
			correctionRow({ id: 4, employee_id: 8 }),
			correctionRow({ id: 5, target_month: '2026-04-01' }),
			correctionRow({
				id: 6,
				component_name: 'Provident Fund',
				component_type: 'deduction',
				amount: '-100.00',
			}),
		];
		const lines = await listPendingFrappePayrollCorrections(fakeDb, {
			employeeId: 7,
			targetMonth: '2026-03',
		});
		expect(lines.map((line) => line.correction_id)).toEqual([1, 6]);
		expect(lines[0]).toMatchObject({
			source_month: '2026-01',
			target_month: '2026-03',
			is_additional_salary: true,
		});
		expect(lines[1]?.amount).toBe(-100);
	});

	it('loadPending batches employees into one grouped map', async () => {
		state.corrections = [
			correctionRow({ id: 1 }),
			correctionRow({ id: 2, employee_id: 8 }),
			correctionRow({ id: 3, status: 'consumed' }),
		];
		const byEmployee = await loadPendingFrappePayrollCorrections(
			fakeDb,
			'2026-03-01',
			[7, 8, 7]
		);
		expect(byEmployee.get(7)?.map((l) => l.correction_id)).toEqual([1]);
		expect(byEmployee.get(8)?.map((l) => l.correction_id)).toEqual([2]);
		expect(byEmployee.has(9)).toBe(false);
		expect(state.correctionSelects).toBe(1);
	});
});

describe('consumeFrappePayrollCorrections', () => {
	it('consumes pending ids exactly once and replays for the same slip', async () => {
		state.corrections = [correctionRow({ id: 11 })];
		const input = {
			employeeId: 7,
			targetMonth: '2026-03',
			slipId: 202,
			correctionIds: [11],
		};
		const first = await consumeFrappePayrollCorrections(fakeDb, input);
		expect(first).toEqual({ consumed_ids: [11], replayed_ids: [] });
		expect(state.corrections[0]).toMatchObject({
			status: 'consumed',
			consumed_by_slip_id: 202,
		});
		const second = await consumeFrappePayrollCorrections(fakeDb, input);
		expect(second).toEqual({ consumed_ids: [], replayed_ids: [11] });
	});

	it('treats an empty id list as a no-op', async () => {
		await expect(
			consumeFrappePayrollCorrections(fakeDb, {
				employeeId: 7,
				targetMonth: '2026-03',
				slipId: 202,
				correctionIds: [],
			})
		).resolves.toEqual({ consumed_ids: [], replayed_ids: [] });
	});

	it('refuses ids consumed by another slip, foreign ids, and missing ids', async () => {
		state.corrections = [
			correctionRow({ id: 11, status: 'consumed', consumed_by_slip_id: 303 }),
			correctionRow({ id: 12, employee_id: 8 }),
			correctionRow({ id: 13, status: 'pending_former_employee' }),
		];
		const attempt = (correctionId: number) =>
			consumeFrappePayrollCorrections(fakeDb, {
				employeeId: 7,
				targetMonth: '2026-03',
				slipId: 202,
				correctionIds: [correctionId],
			});
		await expect(attempt(11)).rejects.toMatchObject({
			code: 'consumption_conflict',
			status: 409,
		});
		await expect(attempt(12)).rejects.toMatchObject({
			code: 'correction_not_pending',
			status: 409,
		});
		await expect(attempt(13)).rejects.toMatchObject({
			code: 'correction_not_pending',
			status: 409,
		});
		await expect(attempt(99)).rejects.toMatchObject({
			code: 'correction_not_found',
			status: 404,
		});
	});

	it('fails closed when the guarded update affects no row', async () => {
		state.corrections = [correctionRow({ id: 11 })];
		state.consumeForceZero = true;
		await expect(
			consumeFrappePayrollCorrections(fakeDb, {
				employeeId: 7,
				targetMonth: '2026-03',
				slipId: 202,
				correctionIds: [11],
			})
		).rejects.toBeInstanceOf(FrappePayrollCorrectionError);
		await expect(
			consumeFrappePayrollCorrections(fakeDb, {
				employeeId: 7,
				targetMonth: '2026-03',
				slipId: 202,
				correctionIds: [11],
			})
		).rejects.toMatchObject({ code: 'consumption_conflict', status: 409 });
	});
});

describe('loadFrappePayrollCorrectionSourceSlipIds', () => {
	it('returns distinct referenced source slip ids in any status', async () => {
		state.corrections = [
			correctionRow({ id: 1, source_slip_id: 101, status: 'pending' }),
			correctionRow({
				id: 2,
				source_slip_id: 101,
				status: 'consumed',
				consumed_by_slip_id: 202,
			}),
			correctionRow({
				id: 3,
				source_slip_id: 102,
				status: 'pending_former_employee',
			}),
			correctionRow({ id: 4, source_slip_id: 103 }),
		];

		const result = await loadFrappePayrollCorrectionSourceSlipIds(
			fakeDb,
			[102, 101]
		);

		expect(result).toEqual([101, 102]);
	});

	it('does not query for an empty slip list', async () => {
		await expect(
			loadFrappePayrollCorrectionSourceSlipIds(fakeDb, [])
		).resolves.toEqual([]);
		expect(state.correctionSelects).toBe(0);
	});

	it('refuses invalid slip ids before querying', async () => {
		await expect(
			loadFrappePayrollCorrectionSourceSlipIds(fakeDb, [0])
		).rejects.toMatchObject({ code: 'invalid_input', status: 400 });
		expect(state.correctionSelects).toBe(0);
	});
});

describe('detachConsumedFrappePayrollCorrections', () => {
	it('returns consumed rows for the slip to pending', async () => {
		state.corrections = [
			correctionRow({ id: 11, status: 'consumed', consumed_by_slip_id: 202 }),
			correctionRow({ id: 12, status: 'consumed', consumed_by_slip_id: 202 }),
			correctionRow({ id: 13, status: 'consumed', consumed_by_slip_id: 303 }),
			correctionRow({ id: 14 }),
		];
		const result = await detachConsumedFrappePayrollCorrections(fakeDb, {
			slipId: 202,
		});
		expect(result).toEqual({ detached_ids: [11, 12] });
		expect(state.corrections[0]).toMatchObject({
			status: 'pending',
			consumed_by_slip_id: null,
			consumed_at: null,
		});
		expect(state.corrections[2]?.status).toBe('consumed');
	});

	it('returns no detached ids when nothing is attached', async () => {
		await expect(
			detachConsumedFrappePayrollCorrections(fakeDb, { slipId: 999 })
		).resolves.toEqual({ detached_ids: [] });
	});

	it('fails closed when the detach update count differs', async () => {
		state.corrections = [
			correctionRow({ id: 11, status: 'consumed', consumed_by_slip_id: 202 }),
		];
		state.detachAffectedOverride = 0;
		await expect(
			detachConsumedFrappePayrollCorrections(fakeDb, { slipId: 202 })
		).rejects.toMatchObject({
			code: 'consumption_conflict',
			status: 409,
		});
	});
});
