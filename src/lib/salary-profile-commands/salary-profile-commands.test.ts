import { describe, expect, it, vi } from 'vitest';
import {
	readSalaryTimeline,
	runSalaryCommand,
} from '@/lib/salary-profile-commands';

// The read contract composes this existing helper; its own calendar logic is
// covered by the payroll calculator suite. A fixed month keeps the basis
// assertion deterministic and avoids loading database-backed payroll modules.
vi.mock('@/utils/payroll-calculator', () => ({
	getWorkingDaysForMonth: vi.fn(async () => ({ workingDays: 25 })),
}));

/**
 * Behaviour tests for the salary command/read core. The core is the public
 * seam the HTTP route and the contention harness both drive, so every
 * assertion here is consumer-visible: returned identity/code/version, the rows
 * the caller-owned transaction was asked to write, audit rows, or the read DTO.
 */

const NOW = '2026-11-15';
const EMPLOYEE_ID = 11;
const AGREEMENT_ID = 71;

type Row = Record<string, unknown>;

interface FakeState {
	employee: Row | null;
	timelineExists: boolean;
	timelineVersion: number;
	canonical: Row[];
	legacy: Row[];
	use: Row[];
	/** Rows of the closed-billing join read: project_id/work_year/work_month/month. */
	billingClosed: Row[];
	attendance: Row[];
	audit: Array<{
		entityType: string;
		entityId: number;
		employeeId: number | null;
		action: string;
		oldValues: Row | null;
		newValues: Row | null;
		performedBy: number;
	}>;
	updates: Array<{ sql: string; params: unknown[] }>;
	inserts: Array<{ sql: string; params: unknown[] }>;
	failAudit: boolean;
	nextInsertId: number;
}

const EMPLOYEE: Row = {
	id: EMPLOYEE_ID,
	employee_id: 'EMP011',
	first_name: 'Asha',
	last_name: 'Rao',
	department: 'Payroll',
	position: 'Analyst',
	employee_type: 'Payroll',
	status: 'active',
	joining_date: '2024-01-01',
	hire_date: null,
	isDelete: 0,
};

const unusedAgreement = (overrides: Row = {}): Row => ({
	id: AGREEMENT_ID,
	employee_id: EMPLOYEE_ID,
	effective_from: '2026-11-01',
	effective_to: null,
	is_active: 1,
	cancelled_at: null,
	salary_type: 'monthly',
	employer_cost: '26000.00',
	gross_salary: '25000.00',
	gross: '25000.00',
	contract_amount: '50000.00',
	std_hours_per_day: '8.0',
	other_allowances: '0.00',
	remarks: 'original note',
	is_manual_override: 0,
	pl_total: 21,
	basic: '12000.00',
	pf_applicable: 1,
	esic_applicable: 1,
	...overrides,
});

function createState(overrides: Partial<FakeState> = {}): FakeState {
	return {
		employee: { ...EMPLOYEE },
		timelineExists: true,
		timelineVersion: 4,
		canonical: [unusedAgreement()],
		legacy: [],
		use: [],
		billingClosed: [],
		attendance: [],
		audit: [],
		updates: [],
		inserts: [],
		failAudit: false,
		nextInsertId: 101,
		...overrides,
	};
}

function salaryUseRow(overrides: Row = {}): Row {
	const row: Row = {
		id: 1,
		employee_id: EMPLOYEE_ID,
		month: '2026-11-01',
		agreement_id: AGREEMENT_ID,
		agreement_source: 'employee_salary_profile',
		evidence: 'payroll_generation',
		is_ambiguous: 0,
		evidence_context: null,
		first_used_by: 9,
		first_used_at: '2026-11-10 10:00:00',
		...overrides,
	};
	if (
		row.evidence_context != null &&
		typeof row.evidence_context !== 'string'
	) {
		row.evidence_context = JSON.stringify(row.evidence_context);
	}
	return row;
}

function insertRow(sql: string, params: readonly unknown[]): Row {
	const match =
		/INSERT INTO employee_salary_profile \(([^)]*)\)\s*VALUES \(([^)]*)\)/s.exec(
			sql
		);
	if (match === null) return {};
	const columns = match[1].split(',').map((column) => column.trim());
	const row: Row = {};
	columns.forEach((column, index) => {
		row[column] = params[index];
	});
	return row;
}

function applyUpdate(
	sql: string,
	params: readonly unknown[],
	rows: Row[]
): number {
	const setSql = sql.slice(sql.indexOf('SET') + 3, sql.indexOf('WHERE'));
	const assignments = setSql
		.split(',')
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	let paramIndex = 0;
	const values: Row = {};
	for (const assignment of assignments) {
		const [columnRaw, valueRaw] = assignment.split('=');
		const column = columnRaw.trim();
		const value = valueRaw.trim();
		if (value.includes('?')) {
			values[column] = params[paramIndex];
			paramIndex += 1;
		} else if (/CURRENT_TIMESTAMP/i.test(value)) {
			values[column] = '2026-11-15 10:00:00';
		} else if (/^-?\d+(\.\d+)?$/.test(value)) {
			values[column] = Number(value);
		} else if (/^NULL$/i.test(value)) {
			values[column] = null;
		}
	}
	const whereParams = params.slice(paramIndex);
	const id = Number(whereParams[0]);
	const index = rows.findIndex((candidate) => Number(candidate.id) === id);
	if (index < 0) return 0;
	// Replace the stored row; the command still holds the pre-update object for
	// its audit snapshot, exactly as mysql2 would for a fresh SELECT.
	rows[index] = { ...rows[index], ...values };
	return 1;
}

function fakeDb(state: FakeState) {
	return {
		execute: async (sql: string, params: readonly unknown[] = []) => {
			const text = String(sql);
			if (text.includes('FROM employees') && text.includes('FOR UPDATE')) {
				return [state.employee === null ? [] : [state.employee], undefined];
			}
			if (text.includes('SELECT id, employee_id, first_name')) {
				return [state.employee === null ? [] : [state.employee], undefined];
			}
			if (
				text.includes('FROM employee_salary_timelines') &&
				text.includes('FOR UPDATE')
			) {
				return [
					state.timelineExists
						? [{ employee_id: EMPLOYEE_ID, version: state.timelineVersion }]
						: [],
					undefined,
				];
			}
			if (
				text.includes('SELECT version') &&
				text.includes('employee_salary_timelines')
			) {
				return [
					state.timelineExists ? [{ version: state.timelineVersion }] : [],
					undefined,
				];
			}
			if (text.startsWith('INSERT INTO employee_salary_profile')) {
				state.inserts.push({ sql: text, params: [...params] });
				const row = insertRow(text, params);
				row.id = state.nextInsertId;
				state.nextInsertId += 1;
				state.canonical.push(row);
				return [{ insertId: row.id, affectedRows: 1 }, undefined];
			}
			if (text.startsWith('UPDATE employee_salary_profile')) {
				state.updates.push({ sql: text, params: [...params] });
				return [
					{ affectedRows: applyUpdate(text, params, state.canonical) },
					undefined,
				];
			}
			if (text.includes('SELECT cancelled_at')) {
				const id = Number(params[0]);
				const row = state.canonical.find(
					(candidate) => Number(candidate.id) === id
				);
				return [
					row === undefined ? [] : [{ cancelled_at: row.cancelled_at }],
					undefined,
				];
			}
			if (text.includes('FROM employee_salary_profile')) {
				return [state.canonical, undefined];
			}
			if (text.includes('FROM salary_structures')) {
				return [state.legacy, undefined];
			}
			if (text.includes('client_billing_closes')) {
				return [state.billingClosed, undefined];
			}
			if (text.includes('FROM employee_salary_payroll_use')) {
				return [state.use, undefined];
			}
			if (text.includes('FROM employee_attendance_summary')) {
				return [state.attendance, undefined];
			}
			if (text.includes('FROM holiday_master')) {
				return [[], undefined];
			}
			if (text.includes('UPDATE employee_salary_timelines')) {
				state.timelineVersion += 1;
				return [{ affectedRows: 1 }, undefined];
			}
			if (text.includes('INSERT INTO employee_salary_timelines')) {
				state.timelineExists = true;
				state.timelineVersion = 1;
				return [{ affectedRows: 1 }, undefined];
			}
			if (text.includes('INSERT INTO payroll_audit_logs')) {
				if (state.failAudit) throw new Error('audit unavailable');
				const [
					entityType,
					entityId,
					employeeId,
					action,
					oldValues,
					newValues,
					,
					,
					,
					performedBy,
				] = params;
				state.audit.push({
					entityType: String(entityType),
					entityId: Number(entityId),
					employeeId: employeeId == null ? null : Number(employeeId),
					action: String(action),
					oldValues:
						oldValues == null ? null : (JSON.parse(String(oldValues)) as Row),
					newValues:
						newValues == null ? null : (JSON.parse(String(newValues)) as Row),
					performedBy: Number(performedBy),
				});
				return [{ insertId: 1 }, undefined];
			}
			return [[], undefined];
		},
	};
}

const correctionInput = {
	operation: 'correct' as const,
	employee_id: EMPLOYEE_ID,
	agreement_id: AGREEMENT_ID,
	expected_timeline_version: 4,
	effective_from: '2026-11-01',
	salary_type: 'monthly',
	employer_cost: 27500,
	std_hours_per_day: 8,
	other_allowances: 500,
	is_manual_override: true,
	remarks: 'corrected note',
};

describe('salary command core — unused correction (issue #437)', () => {
	it('corrects an unused agreement in place and keeps its agreement identity', async () => {
		const state = createState();

		const outcome = await runSalaryCommand(fakeDb(state), correctionInput, {
			actorId: 9,
			now: NOW,
		});

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		expect(outcome.agreement_id).toBe(AGREEMENT_ID);
		expect(outcome.operation).toBe('correct');
		expect(outcome.timeline_version).toBe(5);

		expect(state.inserts).toHaveLength(0);
		expect(state.canonical).toHaveLength(1);
		expect(state.canonical[0].id).toBe(AGREEMENT_ID);
		expect(Number(state.canonical[0].employer_cost)).toBe(27500);
		expect(Number(state.canonical[0].other_allowances)).toBe(500);
		expect(state.canonical[0].remarks).toBe('corrected note');
		expect(Number(state.canonical[0].is_manual_override)).toBe(1);

		expect(state.audit).toHaveLength(1);
		expect(state.audit[0]).toMatchObject({
			entityType: 'salary_profile',
			entityId: AGREEMENT_ID,
			employeeId: EMPLOYEE_ID,
			action: 'correct',
			performedBy: 9,
		});
		expect(state.audit[0].oldValues?.employer_cost).toBe('26000.00');
		expect(state.audit[0].newValues?.employer_cost).toBe(27500);

		// In-place correction preserves recorded legacy references exactly.
		expect(state.canonical[0].gross_salary).toBe('25000.00');
		expect(state.canonical[0].gross).toBe('25000.00');
		expect(state.canonical[0].contract_amount).toBe('50000.00');
	});

	it('keeps a legacy Salary Type when a correction does not change it', async () => {
		const state = createState({
			canonical: [unusedAgreement({ salary_type: 'custom' })],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{ ...correctionInput, salary_type: null },
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		// The new workspace never converts an agreement it was not asked to change.
		expect(state.canonical[0].salary_type).toBe('custom');
	});

	it('keeps a recorded effective_to when the corrected start is unchanged', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					effective_from: '2026-11-01',
					effective_to: '2026-12-31',
				}),
			],
		});

		const outcome = await runSalaryCommand(fakeDb(state), correctionInput, {
			actorId: 9,
			now: NOW,
		});

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		expect(state.canonical[0].effective_to).toBe('2026-12-31');
		// No range maintenance: the target write is the only update.
		expect(state.updates).toHaveLength(1);
	});

	it('preserves a historical gap before an unchanged start', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					id: 70,
					effective_from: '2026-08-01',
					effective_to: '2026-09-30',
				}),
				unusedAgreement(),
			],
		});

		const outcome = await runSalaryCommand(fakeDb(state), correctionInput, {
			actorId: 9,
			now: NOW,
		});

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		expect(
			state.canonical.find((row) => Number(row.id) === 70)?.effective_to
		).toBe('2026-09-30');
		expect(state.updates).toHaveLength(1);
	});

	it('rejects an agreement already used by payroll without writing anything', async () => {
		const state = createState({ use: [salaryUseRow()] });

		const outcome = await runSalaryCommand(fakeDb(state), correctionInput, {
			actorId: 9,
			now: NOW,
		});

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected a conflict');
		expect(outcome.code).toBe('used');
		expect(state.updates).toHaveLength(0);
		expect(state.audit).toHaveLength(0);
	});

	it('rejects Previous agreements as read-only', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					effective_from: '2026-09-01',
					effective_to: '2026-09-30',
				}),
			],
		});

		const outcome = await runSalaryCommand(fakeDb(state), correctionInput, {
			actorId: 9,
			now: NOW,
		});

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected a lifecycle conflict');
		expect(outcome.code).toBe('invalid_lifecycle');
		expect(state.updates).toHaveLength(0);
	});

	it('rejects a stale expected timeline version', async () => {
		const state = createState();
		const outcome = await runSalaryCommand(
			fakeDb(state),
			{ ...correctionInput, expected_timeline_version: 3 },
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected a stale conflict');
		expect(outcome.code).toBe('stale_version');
		expect(outcome.details).toEqual({
			expected_version: 3,
			actual_version: 4,
		});
		expect(state.updates).toHaveLength(0);
		expect(state.audit).toHaveLength(0);
	});

	it('rejects live attendance PL usage and legacy gross as write inputs', async () => {
		const state = createState();
		for (const field of [
			'pl_used',
			'pl_balance',
			'gross_salary',
			'contract_amount',
		]) {
			const outcome = await runSalaryCommand(
				fakeDb(state),
				{ ...correctionInput, [field]: 10 },
				{ actorId: 9, now: NOW }
			);
			expect(outcome.ok).toBe(false);
			if (outcome.ok) throw new Error('expected invalid input');
			expect(outcome.code).toBe('invalid_input');
		}
		expect(state.updates).toHaveLength(0);
	});

	it('rejects a missing or foreign agreement instead of succeeding on zero rows', async () => {
		const state = createState();
		const outcome = await runSalaryCommand(
			fakeDb(state),
			{ ...correctionInput, agreement_id: 999 },
			{ actorId: 9, now: NOW }
		);
		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected missing agreement');
		expect(outcome.code).toBe('agreement_not_found');
		expect(state.updates).toHaveLength(0);
		expect(state.audit).toHaveLength(0);
	});
});

describe('salary command core — revision and range maintenance (#437)', () => {
	it('refuses a second initial agreement when one already exists', async () => {
		const state = createState();
		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'create-initial',
				employee_id: EMPLOYEE_ID,
				expected_timeline_version: 4,
				effective_from: '2026-12-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);
		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected lifecycle conflict');
		expect(outcome.code).toBe('invalid_lifecycle');
		expect(state.inserts).toHaveLength(0);
	});

	it('rejects a revision into an earlier month', async () => {
		const state = createState({
			canonical: [unusedAgreement({ effective_from: '2026-09-01' })],
		});
		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-10-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);
		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected earlier-month conflict');
		expect(outcome.code).toBe('earlier_month');
	});

	it('rejects a scheduled correction moved into an earlier month or a mid-month start', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					effective_from: '2026-12-01',
					employer_cost: '30000.00',
				}),
			],
		});
		const earlier = await runSalaryCommand(
			fakeDb(state),
			{ ...correctionInput, effective_from: '2026-10-01' },
			{ actorId: 9, now: NOW }
		);
		expect(earlier.ok).toBe(false);
		if (earlier.ok) throw new Error('expected earlier-month conflict');
		expect(earlier.code).toBe('earlier_month');

		const midMonth = await runSalaryCommand(
			fakeDb(state),
			{ ...correctionInput, effective_from: '2026-12-15' },
			{ actorId: 9, now: NOW }
		);
		expect(midMonth.ok).toBe(false);
		if (midMonth.ok) throw new Error('expected mid-month conflict');
		expect(midMonth.code).toBe('invalid_input');
	});

	it('creates a successor, preserves the predecessor and leaves legacy references unset', async () => {
		const state = createState();

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-12-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
				other_allowances: 750,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		expect(outcome.agreement_id).toBe(101);
		expect(outcome.classification).toBe('scheduled');
		expect(state.canonical).toHaveLength(2);
		const predecessor = state.canonical.find(
			(row) => Number(row.id) === AGREEMENT_ID
		);
		const successor = state.canonical.find((row) => Number(row.id) === 101);
		expect(predecessor?.effective_to).toBe('2026-11-30');
		expect(predecessor?.employer_cost).toBe('26000.00');
		expect(successor?.employer_cost).toBe('30000.00');
		expect(Number(successor?.other_allowances)).toBe(750);
		// Copied supported setting, but no legacy amount or contract amount.
		expect(successor?.remarks).toBe('original note');
		expect(successor?.gross_salary).toBeUndefined();
		expect(successor?.gross).toBeUndefined();
		expect(successor?.contract_amount).toBeUndefined();
		expect(state.audit[0].action).toBe('revise');
		expect(state.audit[0].oldValues?.id).toBe(AGREEMENT_ID);
		expect(state.audit[0].newValues?.id).toBe(101);
	});

	it('rejects a revision starting on an existing non-cancelled date', async () => {
		const state = createState();
		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-11-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected a date conflict');
		expect(outcome.code).toBe('date_conflict');
		expect(state.inserts).toHaveLength(0);
	});

	it('rejects a revision that would displace an exact future payroll use', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					effective_from: '2026-10-01',
				}),
			],
			use: [
				salaryUseRow({
					month: '2026-12-01',
					evidence: 'payroll_generation',
				}),
			],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-11-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected protected use');
		expect(outcome.code).toBe('protected');
		expect(state.inserts).toHaveLength(0);
		expect(state.audit).toHaveLength(0);
	});

	it('rejects a revision into an exact used month', async () => {
		const state = createState({
			use: [salaryUseRow({ month: '2026-12-01' })],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-12-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected used');
		expect(outcome.code).toBe('used');
	});

	it('moves an unused scheduled agreement to another future month and reconnects its neighbours', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					id: 70,
					effective_from: '2026-11-01',
					effective_to: '2026-11-30',
				}),
				unusedAgreement({
					id: AGREEMENT_ID,
					effective_from: '2026-12-01',
					effective_to: null,
					employer_cost: '30000.00',
				}),
			],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				...correctionInput,
				effective_from: '2027-01-01',
				employer_cost: 31000,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		expect(outcome.classification).toBe('scheduled');
		const moved = state.canonical.find(
			(row) => Number(row.id) === AGREEMENT_ID
		);
		const predecessor = state.canonical.find((row) => Number(row.id) === 70);
		expect(moved?.effective_from).toBe('2027-01-01');
		expect(moved?.effective_to).toBeNull();
		expect(Number(moved?.employer_cost)).toBe(31000);
		expect(predecessor?.effective_to).toBe('2026-12-31');
	});

	it('inserts a revision before an existing scheduled successor', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					id: AGREEMENT_ID,
					effective_from: '2026-10-01',
					effective_to: null,
				}),
				unusedAgreement({
					id: 72,
					effective_from: '2026-12-01',
					effective_to: null,
					employer_cost: '32000.00',
				}),
			],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-11-01',
				salary_type: 'monthly',
				employer_cost: 28000,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		const predecessor = state.canonical.find(
			(row) => Number(row.id) === AGREEMENT_ID
		);
		const successor = state.canonical.find((row) => Number(row.id) === 72);
		const inserted = state.canonical.find((row) => Number(row.id) === 101);
		expect(predecessor?.effective_to).toBe('2026-10-31');
		expect(inserted?.effective_from).toBe('2026-11-01');
		expect(inserted?.effective_to).toBe('2026-11-30');
		expect(successor?.effective_from).toBe('2026-12-01');
	});

	it('refuses a revision that skips an existing scheduled successor', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					id: AGREEMENT_ID,
					effective_from: '2026-10-01',
					effective_to: null,
				}),
				unusedAgreement({
					id: 72,
					effective_from: '2026-12-01',
					effective_to: null,
					employer_cost: '32000.00',
				}),
			],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2027-01-01',
				salary_type: 'monthly',
				employer_cost: 28000,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected lifecycle conflict');
		expect(outcome.code).toBe('invalid_lifecycle');
		expect(state.inserts).toHaveLength(0);
	});

	it('allows a used current agreement to gain a successor in an unused month', async () => {
		const state = createState({
			use: [salaryUseRow({ month: '2026-11-01' })],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-12-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		// The used month still resolves to the same agreement; only the future
		// period moved to the successor.
		const predecessor = state.canonical.find(
			(row) => Number(row.id) === AGREEMENT_ID
		);
		expect(predecessor?.effective_to).toBe('2026-11-30');
		expect(state.canonical).toHaveLength(2);
	});
});

describe('salary command core — known-month ambiguity (#437)', () => {
	const ambiguous = (month: string, overrides: Row = {}) =>
		salaryUseRow({
			month,
			agreement_id: null,
			agreement_source: null,
			evidence: 'legacy_slip',
			is_ambiguous: 1,
			evidence_context: {
				candidate_agreements: [
					{
						agreement_id: AGREEMENT_ID,
						agreement_source: 'employee_salary_profile',
					},
				],
			},
			...overrides,
		});

	it('allows a clean future revision while October coverage stays unchanged', async () => {
		const state = createState({
			canonical: [unusedAgreement({ effective_from: '2026-10-01' })],
			use: [ambiguous('2026-10-01')],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-12-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		expect(state.canonical).toHaveLength(2);
		// The ambiguous month is still covered by the same confirmed candidate.
		expect(
			state.canonical.find((row) => Number(row.id) === AGREEMENT_ID)
				?.effective_to
		).toBe('2026-11-30');
	});

	it('rejects a change that captures an ambiguous month into a new agreement', async () => {
		const state = createState({
			canonical: [unusedAgreement({ effective_from: '2026-09-01' })],
			use: [ambiguous('2026-10-01')],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-10-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: '2026-10-15' }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected protected ambiguity');
		expect(outcome.code).toBe('protected');
		expect(outcome.details?.reason).toBe('ambiguous_month_coverage');
	});

	it('forbids an in-place correction of a plausible ambiguous candidate', async () => {
		const state = createState({
			canonical: [unusedAgreement({ effective_from: '2026-10-01' })],
			use: [ambiguous('2026-10-01')],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{ ...correctionInput, effective_from: '2026-10-01' },
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected protected ambiguity');
		expect(outcome.code).toBe('used');
		expect(outcome.details?.reason).toBe('ambiguous_use');
	});

	it('blocks every timeline write when prior use has no provable month', async () => {
		const state = createState({
			use: [
				salaryUseRow({
					month: null,
					agreement_id: null,
					agreement_source: null,
					evidence: 'legacy_slip',
					is_ambiguous: 1,
				}),
			],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-12-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected unknown-history conflict');
		expect(outcome.code).toBe('ambiguous_history');
		expect(state.inserts).toHaveLength(0);
	});
});

describe('salary command core — cancellation and initial setup (#437)', () => {
	it('cancels a scheduled revision, retains it and reconnects predecessor coverage', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					id: 70,
					effective_from: '2026-11-01',
					effective_to: '2026-11-30',
				}),
				unusedAgreement({
					id: AGREEMENT_ID,
					effective_from: '2026-12-01',
					effective_to: null,
					employer_cost: '30000.00',
				}),
			],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'cancel',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				cancellation_reason: 'hike withdrawn',
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		expect(outcome.classification).toBe('cancelled');
		const cancelled = state.canonical.find(
			(row) => Number(row.id) === AGREEMENT_ID
		);
		const predecessor = state.canonical.find((row) => Number(row.id) === 70);
		expect(Number(cancelled?.is_active)).toBe(0);
		expect(cancelled?.cancelled_at).toBe('2026-11-15 10:00:00');
		expect(Number(cancelled?.cancelled_by)).toBe(9);
		expect(cancelled?.cancelled_reason).toBe('hike withdrawn');
		expect(predecessor?.effective_to).toBeNull();
		expect(state.audit[0].action).toBe('cancel');
	});

	it('reconnects the predecessor directly to the successor when cancelling a middle schedule', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					id: 70,
					effective_from: '2026-11-01',
					effective_to: '2026-11-30',
				}),
				unusedAgreement({
					id: AGREEMENT_ID,
					effective_from: '2026-12-01',
					effective_to: '2026-12-31',
					employer_cost: '30000.00',
				}),
				unusedAgreement({
					id: 73,
					effective_from: '2027-01-01',
					effective_to: null,
					employer_cost: '32000.00',
				}),
			],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'cancel',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		const predecessor = state.canonical.find((row) => Number(row.id) === 70);
		const successor = state.canonical.find((row) => Number(row.id) === 73);
		expect(predecessor?.effective_to).toBe('2026-12-31');
		expect(successor?.effective_from).toBe('2027-01-01');
	});

	it('refuses to cancel a scheduled agreement already used by generated payroll', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					id: 70,
					effective_from: '2026-11-01',
					effective_to: '2026-11-30',
				}),
				unusedAgreement({
					id: AGREEMENT_ID,
					effective_from: '2026-12-01',
					effective_to: null,
					employer_cost: '30000.00',
				}),
			],
			use: [
				salaryUseRow({
					month: '2026-12-01',
					agreement_id: AGREEMENT_ID,
				}),
			],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'cancel',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected used');
		expect(outcome.code).toBe('used');
		expect(state.audit).toHaveLength(0);
	});

	it('refuses to cancel a current agreement', async () => {
		const state = createState();
		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'cancel',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
			},
			{ actorId: 9, now: NOW }
		);
		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected lifecycle conflict');
		expect(outcome.code).toBe('invalid_lifecycle');
	});

	it('allows mid-month initial setup only at the verified joining date', async () => {
		const state = createState({
			employee: { ...EMPLOYEE, joining_date: '2026-11-10' },
			canonical: [],
			use: [],
		});
		const input = {
			operation: 'create-initial' as const,
			employee_id: EMPLOYEE_ID,
			expected_timeline_version: 4,
			effective_from: '2026-11-10',
			salary_type: 'monthly',
			employer_cost: 26000,
			std_hours_per_day: 8,
		};

		const accepted = await runSalaryCommand(fakeDb(state), input, {
			actorId: 9,
			now: NOW,
		});
		expect(accepted.ok).toBe(true);
		if (!accepted.ok) throw new Error(accepted.message);
		expect(accepted.classification).toBe('current');

		const rejectedState = createState({
			employee: { ...EMPLOYEE, joining_date: '2026-11-10' },
			canonical: [],
			use: [],
		});
		const rejected = await runSalaryCommand(
			fakeDb(rejectedState),
			{ ...input, effective_from: '2026-11-12' },
			{ actorId: 9, now: NOW }
		);
		expect(rejected.ok).toBe(false);
		if (rejected.ok) throw new Error('expected invalid joining date');
		expect(rejected.code).toBe('invalid_input');
		expect(rejectedState.inserts).toHaveLength(0);
	});

	it('refuses to backdate a history-free initial agreement without a verified start date', async () => {
		const state = createState({
			employee: { ...EMPLOYEE, joining_date: null, hire_date: null },
			canonical: [],
			use: [],
		});
		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'create-initial',
				employee_id: EMPLOYEE_ID,
				expected_timeline_version: 4,
				effective_from: '2026-10-01',
				salary_type: 'monthly',
				employer_cost: 26000,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);
		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected earlier-month conflict');
		expect(outcome.code).toBe('earlier_month');
	});

	it('onboards a legacy-only employee prospectively without inventing legacy references', async () => {
		const legacy = {
			id: 5,
			employee_id: EMPLOYEE_ID,
			effective_from: '2026-09-01',
			effective_to: null,
			is_active: 1,
			pay_type: 'monthly',
			gross_salary: '20000.00',
			standard_hours_per_day: '8.00',
		};
		const state = createState({
			canonical: [],
			legacy: [legacy],
			use: [
				salaryUseRow({
					month: '2026-09-01',
					agreement_id: 5,
					agreement_source: 'salary_structures',
					evidence: 'legacy_slip',
				}),
			],
		});
		const input = {
			operation: 'create-initial' as const,
			employee_id: EMPLOYEE_ID,
			expected_timeline_version: 4,
			effective_from: '2026-11-01',
			salary_type: 'monthly',
			employer_cost: 26000,
			std_hours_per_day: 8,
		};

		const outcome = await runSalaryCommand(fakeDb(state), input, {
			actorId: 9,
			now: NOW,
		});
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		const created = state.canonical.find((row) => Number(row.id) === 101);
		expect(created?.gross_salary).toBeUndefined();
		expect(created?.gross).toBeUndefined();
		expect(created?.contract_amount).toBeUndefined();

		const backdatedState = createState({
			canonical: [],
			legacy: [legacy],
			use: state.use,
		});
		const backdated = await runSalaryCommand(
			fakeDb(backdatedState),
			{ ...input, effective_from: '2026-09-01' },
			{ actorId: 9, now: NOW }
		);
		expect(backdated.ok).toBe(false);
		if (backdated.ok) throw new Error('expected earlier-month conflict');
		expect(backdated.code).toBe('earlier_month');
	});

	it('rolls a required-audit failure back to the caller by rejecting', async () => {
		const state = createState({ failAudit: true });

		await expect(
			runSalaryCommand(fakeDb(state), correctionInput, {
				actorId: 9,
				now: NOW,
			})
		).rejects.toThrow('audit unavailable');
	});
});

describe('salary timeline read (#437)', () => {
	const readState = () =>
		createState({
			timelineVersion: 7,
			canonical: [
				unusedAgreement({
					id: 70,
					effective_from: '2026-09-01',
					effective_to: '2026-09-30',
					employer_cost: '24000.00',
				}),
				unusedAgreement({
					id: AGREEMENT_ID,
					effective_from: '2026-11-01',
					effective_to: null,
					remarks: 'current note',
					is_manual_override: 1,
				}),
				unusedAgreement({
					id: 72,
					effective_from: '2026-12-01',
					effective_to: null,
					employer_cost: '30000.00',
				}),
				unusedAgreement({
					id: 74,
					effective_from: '2026-08-01',
					effective_to: '2026-08-31',
					is_active: 0,
					cancelled_at: '2026-08-05 10:00:00',
					cancelled_by: 9,
					cancelled_reason: 'withdrawn',
				}),
			],
			legacy: [
				{
					id: 5,
					employee_id: EMPLOYEE_ID,
					effective_from: '2025-01-01',
					effective_to: '2025-12-31',
					is_active: 1,
					pay_type: 'monthly',
					gross_salary: '20000.00',
					standard_hours_per_day: '8.00',
				},
			],
			use: [
				salaryUseRow({ month: '2026-11-01' }),
				salaryUseRow({
					id: 2,
					month: '2026-10-01',
					agreement_id: null,
					agreement_source: null,
					evidence: 'legacy_slip',
					is_ambiguous: 1,
					evidence_context: {
						candidate_agreements: [
							{
								agreement_id: AGREEMENT_ID,
								agreement_source: 'employee_salary_profile',
							},
						],
					},
				}),
			],
			attendance: [
				{
					month: '2026-03',
					total_privilege_leave: 2,
				},
				{
					month: '2026-11',
					total_privilege_leave: 1,
				},
			],
		});

	it('returns the payroll-only timeline, CTC disclosure, basis and leave usage', async () => {
		const result = await readSalaryTimeline(fakeDb(readState()), EMPLOYEE_ID, {
			serverDate: NOW,
			month: '2026-11',
			permissions: { update: true, delete: true },
		});

		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error(result.message);
		const timeline = result.timeline;
		expect(timeline.employee).toMatchObject({
			id: EMPLOYEE_ID,
			employee_code: 'EMP011',
			full_name: 'Asha Rao',
		});
		expect(timeline.timeline_version).toBe(7);
		expect(timeline.month).toBe('2026-11-01');
		expect(timeline.use.months).toContain('2026-11-01');
		expect(timeline.use.ambiguous_months).toEqual(['2026-10-01']);
		expect(timeline.current).toMatchObject({
			state: 'selected',
			agreement_id: AGREEMENT_ID,
			agreement_source: 'employee_salary_profile',
		});
		expect(timeline.legacy_current.state).toBe('unavailable');

		const byId = new Map(
			timeline.agreements.map((agreement) => [
				`${agreement.agreement_source}:${agreement.agreement_id}`,
				agreement,
			])
		);
		const current = byId.get(`employee_salary_profile:${AGREEMENT_ID}`);
		expect(current?.classification).toBe('current');
		expect(current?.used).toBe(true);
		expect(current?.read_only).toBe(true);
		expect(current?.ctc).toMatchObject({
			status: 'resolved',
			amount: 26000,
			source: 'employer_cost',
			legacy_fallback: false,
		});
		expect(current?.settings.remarks).toBe('current note');
		expect(Number(current?.settings.is_manual_override)).toBe(1);
		expect(current?.actions).not.toContain('correct');
		expect(current?.actions).not.toContain('cancel');

		const scheduled = byId.get('employee_salary_profile:72');
		expect(scheduled?.classification).toBe('scheduled');
		expect(scheduled?.actions).toEqual(
			expect.arrayContaining(['correct', 'revise', 'cancel'])
		);

		const previous = byId.get('employee_salary_profile:70');
		expect(previous?.classification).toBe('previous');
		expect(previous?.read_only).toBe(true);
		expect(previous?.actions).toEqual([]);

		const cancelled = byId.get('employee_salary_profile:74');
		expect(cancelled?.classification).toBe('cancelled');
		expect(cancelled?.cancelled_reason).toBe('withdrawn');
		expect(cancelled?.read_only).toBe(true);

		const legacy = byId.get('salary_structures:5');
		expect(legacy?.read_only).toBe(true);
		expect(legacy?.ctc).toMatchObject({
			status: 'resolved',
			amount: 20000,
			source: 'gross_salary',
			legacy_fallback: true,
		});

		expect(timeline.basis.working_days).toBeGreaterThan(0);
		expect(timeline.basis.std_hours_per_day).toBe(8);
		expect(timeline.basis.basis_hours).toBe(timeline.basis.working_days * 8);
		expect(timeline.leave_usage).toMatchObject({
			year: 2026,
			month: '2026-11-01',
			pl_total: 21,
			used: 3,
			month_used: 1,
			balance: 18,
			source: 'employee_attendance_summary',
		});
		expect(timeline.permissions).toEqual({
			can_read: true,
			can_update: true,
			can_delete: true,
		});
	});

	it('regression: historical views do not make ended or already-started agreements writable again', async () => {
		const result = await readSalaryTimeline(fakeDb(readState()), EMPLOYEE_ID, {
			asOf: '2026-09-15',
			serverDate: '2026-12-15',
			permissions: { update: true, delete: true },
		});

		if (!result.ok) throw new Error(result.message);
		const previous = result.timeline.agreements.find(
			(agreement) => agreement.agreement_id === 70
		);
		const started = result.timeline.agreements.find(
			(agreement) => agreement.agreement_id === 72
		);
		expect(previous).toMatchObject({
			classification: 'current',
			read_only: true,
			actions: [],
		});
		expect(started?.classification).toBe('scheduled');
		expect(started?.actions).not.toContain('cancel');
	});

	it('presents no write actions to a payroll read-only caller', async () => {
		const result = await readSalaryTimeline(fakeDb(readState()), EMPLOYEE_ID, {
			serverDate: NOW,
			month: '2026-11',
			permissions: { update: false, delete: false },
		});
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error(result.message);
		const scheduled = result.timeline.agreements.find(
			(agreement) =>
				agreement.agreement_source === 'employee_salary_profile' &&
				agreement.agreement_id === 72
		);
		expect(scheduled?.actions).toEqual([]);
		expect(scheduled?.action_blockers).toContain('permission');
	});

	it('returns 404 for a soft-deleted Employee and 400 for a malformed month', async () => {
		const deleted = createState({
			employee: { ...EMPLOYEE, isDelete: 1 },
		});
		const missing = await readSalaryTimeline(fakeDb(deleted), EMPLOYEE_ID, {
			serverDate: NOW,
		});
		expect(missing.ok).toBe(false);
		if (missing.ok) throw new Error('expected missing employee');
		expect(missing.status).toBe(404);
		expect(missing.code).toBe('employee_not_found');

		const invalid = await readSalaryTimeline(fakeDb(readState()), EMPLOYEE_ID, {
			serverDate: NOW,
			month: '2026-13',
		});
		expect(invalid.ok).toBe(false);
		if (invalid.ok) throw new Error('expected invalid month');
		expect(invalid.status).toBe(400);
		expect(invalid.code).toBe('invalid_input');
	});
});

describe('salary pay terms — explicit Pay Basis (#504)', () => {
	it('saves a monthly basis independently of Salary Type', async () => {
		const state = createState({
			canonical: [unusedAgreement({ hourly_rate: '125.00' })],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				...correctionInput,
				salary_type: 'hourly',
				pay_basis: 'monthly',
				monthly_earnings: 40000,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		expect(state.canonical[0].salary_type).toBe('hourly');
		expect(state.canonical[0].pay_basis).toBe('monthly');
		expect(Number(state.canonical[0].monthly_earnings)).toBe(40000);
		expect(state.canonical[0].hourly_wage ?? null).toBeNull();
		// The wage is never worked out from CTC or the legacy hourly rate.
		expect(state.canonical[0].hourly_rate).toBe('125.00');
		expect(state.audit[0].newValues?.pay_basis).toBe('monthly');
	});

	it('saves an hourly basis with an explicit hourly wage', async () => {
		const state = createState();

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				...correctionInput,
				salary_type: 'monthly',
				pay_basis: 'hourly',
				hourly_wage: 200,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		expect(state.canonical[0].pay_basis).toBe('hourly');
		expect(Number(state.canonical[0].hourly_wage)).toBe(200);
		expect(state.canonical[0].monthly_earnings ?? null).toBeNull();
	});

	it('rejects a chosen basis without its amount and writes nothing', async () => {
		const state = createState();

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{ ...correctionInput, pay_basis: 'monthly' },
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected invalid input');
		expect(outcome.code).toBe('invalid_input');
		expect(outcome.details).toMatchObject({ field: 'monthly_earnings' });
		expect(state.updates).toHaveLength(0);
		expect(state.audit).toHaveLength(0);
	});

	it('rejects an agreed amount recorded without a Pay Basis', async () => {
		const state = createState();

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{ ...correctionInput, hourly_wage: 200 },
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected invalid input');
		expect(outcome.details).toMatchObject({ field: 'pay_basis' });
		expect(state.updates).toHaveLength(0);
	});

	it('rejects the amount belonging to the other basis', async () => {
		const state = createState();

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				...correctionInput,
				pay_basis: 'hourly',
				hourly_wage: 200,
				monthly_earnings: 40000,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected invalid input');
		expect(outcome.details).toMatchObject({ field: 'monthly_earnings' });
		expect(state.updates).toHaveLength(0);
	});

	it('rejects an unsupported Pay Basis value', async () => {
		const state = createState();

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				...correctionInput,
				pay_basis: 'weekly',
				hourly_wage: 200,
			} as unknown as typeof correctionInput,
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected invalid input');
		expect(outcome.code).toBe('invalid_input');
		expect(state.updates).toHaveLength(0);
	});

	it('leaves legacy agreements without pay terms instead of inferring them from CTC', async () => {
		const state = createState({
			canonical: [unusedAgreement({ hourly_rate: '125.00' })],
		});

		const outcome = await runSalaryCommand(fakeDb(state), correctionInput, {
			actorId: 9,
			now: NOW,
		});

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		expect(state.canonical[0].pay_basis ?? null).toBeNull();
		expect(state.canonical[0].monthly_earnings ?? null).toBeNull();
		expect(state.canonical[0].hourly_wage ?? null).toBeNull();
		expect(state.canonical[0].hourly_rate).toBe('125.00');
	});

	it('switching basis clears the inactive amount only on an explicit clear', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					pay_basis: 'monthly',
					monthly_earnings: '40000.00',
				}),
			],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				...correctionInput,
				pay_basis: 'hourly',
				hourly_wage: 250,
				monthly_earnings: null,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		expect(state.canonical[0].pay_basis).toBe('hourly');
		expect(Number(state.canonical[0].hourly_wage)).toBe(250);
		expect(state.canonical[0].monthly_earnings ?? null).toBeNull();
	});

	it('copies pay terms into a dated revision without the retired overtime rate', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					pay_basis: 'monthly',
					monthly_earnings: '40000.00',
					overtime_rate: '300.00',
				}),
			],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-12-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		const revision = state.canonical.find(
			(row) => row.effective_from === '2026-12-01'
		);
		expect(revision?.pay_basis).toBe('monthly');
		expect(Number(revision?.monthly_earnings)).toBe(40000);
		expect(revision?.hourly_wage ?? null).toBeNull();
		expect(revision?.overtime_rate ?? null).toBeNull();
	});

	it('still refuses pay-term changes on an agreement payroll already used', async () => {
		const state = createState({
			use: [salaryUseRow()],
			canonical: [
				unusedAgreement({
					pay_basis: 'monthly',
					monthly_earnings: '40000.00',
					overtime_rate: '300.00',
				}),
			],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				...correctionInput,
				pay_basis: 'hourly',
				hourly_wage: 250,
				monthly_earnings: null,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected a used conflict');
		expect(outcome.code).toBe('used');
		expect(state.updates).toHaveLength(0);
		expect(state.canonical[0].pay_basis).toBe('monthly');
	});

	it('refuses retired overtime settings and writes nothing', async () => {
		const rateState = createState();
		const rate = await runSalaryCommand(
			fakeDb(rateState),
			{
				...correctionInput,
				overtime_rate: 300,
			} as unknown as typeof correctionInput,
			{ actorId: 9, now: NOW }
		);
		expect(rate.ok).toBe(false);
		if (rate.ok) throw new Error('expected invalid input');
		expect(rate.code).toBe('invalid_input');
		expect(rate.message).toContain('overtime_rate');
		expect(rateState.updates).toHaveLength(0);

		const multiplierState = createState();
		const multiplier = await runSalaryCommand(
			fakeDb(multiplierState),
			{
				...correctionInput,
				ot_multiplier: 1.5,
			} as unknown as typeof correctionInput,
			{ actorId: 9, now: NOW }
		);
		expect(multiplier.ok).toBe(false);
		if (multiplier.ok) throw new Error('expected invalid input');
		expect(multiplier.code).toBe('invalid_input');
		expect(multiplier.message).toContain('ot_multiplier');
		expect(multiplierState.updates).toHaveLength(0);
	});

	it('projects complete, legacy and partly-missing pay terms on the timeline read', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					id: 70,
					effective_from: '2026-09-01',
					effective_to: '2026-09-30',
				}),
				unusedAgreement({
					pay_basis: 'hourly',
					hourly_wage: '200.00',
					overtime_rate: '300.00',
				}),
				unusedAgreement({
					id: 72,
					effective_from: '2026-12-01',
					pay_basis: 'monthly',
				}),
			],
		});

		const result = await readSalaryTimeline(fakeDb(state), EMPLOYEE_ID, {
			serverDate: NOW,
			month: '2026-11',
			permissions: { update: true, delete: true },
		});
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error(result.message);
		const byId = new Map(
			result.timeline.agreements.map((agreement) => [
				agreement.agreement_id,
				agreement,
			])
		);
		expect(byId.get(AGREEMENT_ID)?.pay_terms).toEqual({
			pay_basis: 'hourly',
			monthly_earnings: null,
			hourly_wage: 200,
			overtime_rate: null,
			legacy: false,
			complete: true,
			missing_fields: [],
			conflicting_fields: [],
		});
		expect(byId.get(70)?.pay_terms).toMatchObject({
			pay_basis: null,
			monthly_earnings: null,
			hourly_wage: null,
			overtime_rate: null,
			legacy: true,
			complete: false,
			missing_fields: ['pay_basis'],
		});
		expect(byId.get(72)?.pay_terms).toMatchObject({
			pay_basis: 'monthly',
			complete: false,
			missing_fields: ['monthly_earnings'],
		});
	});
});

describe('salary statutory evidence — India rules (#511)', () => {
	it('saves the recorded statutory evidence HR uses to resolve blockers', async () => {
		const state = createState();

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				...correctionInput,
				employment_state: 'Maharashtra',
				employee_gender: 'Female',
				date_of_birth: '1961-05-01',
				eps_member: 1,
				is_person_with_disability: 1,
				lwf_exempted: 1,
				pf_wage_ceiling: 'actual',
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		expect(state.canonical[0].employment_state).toBe('Maharashtra');
		expect(state.canonical[0].employee_gender).toBe('Female');
		expect(String(state.canonical[0].date_of_birth)).toContain('1961-05-01');
		expect(Number(state.canonical[0].eps_member)).toBe(1);
		expect(Number(state.canonical[0].is_person_with_disability)).toBe(1);
		expect(Number(state.canonical[0].lwf_exempted)).toBe(1);
		expect(Number(state.canonical[0].contribute_on_actual_pf_wage)).toBe(1);
		expect(state.canonical[0].pf_wage_ceiling).toBeUndefined();
		expect(state.audit[0].newValues?.employment_state).toBe('Maharashtra');
	});

	it('rejects an unsupported PF wage ceiling and an invalid date of birth without writing', async () => {
		const badCeiling = createState();
		const ceilingOutcome = await runSalaryCommand(
			fakeDb(badCeiling),
			{ ...correctionInput, pf_wage_ceiling: '20000' },
			{ actorId: 9, now: NOW }
		);
		expect(ceilingOutcome.ok).toBe(false);
		if (ceilingOutcome.ok) throw new Error('expected invalid input');
		expect(ceilingOutcome.code).toBe('invalid_input');
		expect(badCeiling.updates).toHaveLength(0);

		const badDate = createState();
		const dateOutcome = await runSalaryCommand(
			fakeDb(badDate),
			{ ...correctionInput, date_of_birth: 'not-a-date' },
			{ actorId: 9, now: NOW }
		);
		expect(dateOutcome.ok).toBe(false);
		if (dateOutcome.ok) throw new Error('expected invalid input');
		expect(dateOutcome.code).toBe('invalid_input');
		expect(badDate.updates).toHaveLength(0);
	});

	it('copies statutory evidence into a dated revision', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					employment_state: 'Maharashtra',
					employee_gender: 'Female',
					date_of_birth: '1961-05-01',
					eps_member: 1,
					contribute_on_actual_pf_wage: 1,
				}),
			],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-12-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		const revision = state.canonical.find(
			(row) => row.effective_from === '2026-12-01'
		);
		expect(revision?.employment_state).toBe('Maharashtra');
		expect(revision?.employee_gender).toBe('Female');
		expect(Number(revision?.eps_member)).toBe(1);
		expect(Number(revision?.contribute_on_actual_pf_wage)).toBe(1);
		expect(revision?.pf_wage_ceiling).toBeUndefined();
	});
});

describe('salary statutory vocabulary hardening (#525)', () => {
	it('normalizes supported state and gender case and whitespace on every write', async () => {
		const state = createState();
		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				...correctionInput,
				employment_state: '  maharashtra  ',
				employee_gender: '  fEmAlE  ',
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		expect(state.canonical[0].employment_state).toBe('Maharashtra');
		expect(state.canonical[0].employee_gender).toBe('Female');
		expect(state.audit[0].newValues?.employment_state).toBe('Maharashtra');
		expect(state.audit[0].newValues?.employee_gender).toBe('Female');

		const initial = createState({ canonical: [], use: [] });
		const initialOutcome = await runSalaryCommand(
			fakeDb(initial),
			{
				operation: 'create-initial',
				employee_id: EMPLOYEE_ID,
				expected_timeline_version: 4,
				effective_from: '2026-12-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
				employment_state: '  west\t  bengal ',
				employee_gender: 'MALE',
			},
			{ actorId: 9, now: NOW }
		);

		expect(initialOutcome.ok).toBe(true);
		if (!initialOutcome.ok) throw new Error(initialOutcome.message);
		expect(initial.canonical[0].employment_state).toBe('West Bengal');
		expect(initial.canonical[0].employee_gender).toBe('Male');
	});

	it('preserves nullable state and gender when cleared with null or blank text', async () => {
		for (const clearValue of [null, '', '   \t ']) {
			const state = createState({
				canonical: [
					unusedAgreement({
						employment_state: 'Maharashtra',
						employee_gender: 'Female',
					}),
				],
			});
			const outcome = await runSalaryCommand(
				fakeDb(state),
				{
					...correctionInput,
					employment_state: clearValue,
					employee_gender: clearValue,
				},
				{ actorId: 9, now: NOW }
			);

			expect(outcome.ok).toBe(true);
			if (!outcome.ok) throw new Error(outcome.message);
			expect(state.canonical[0].employment_state).toBeNull();
			expect(state.canonical[0].employee_gender).toBeNull();
			expect(state.updates).toHaveLength(1);
		}
	});

	it('rejects unsupported state and gender values before any SQL write', async () => {
		const invalidInputs: readonly Row[] = [
			{ employment_state: 'Atlantis' },
			{ employment_state: 'Maharashtra, India' },
			{ employment_state: 42 },
			{ employee_gender: 'M' },
			{ employee_gender: ' femaleish ' },
			{ employee_gender: ['Female'] },
		];

		for (const invalid of invalidInputs) {
			const state = createState();
			const field = Object.keys(invalid)[0];
			const outcome = await runSalaryCommand(
				fakeDb(state),
				{
					...correctionInput,
					...invalid,
				} as unknown as Parameters<typeof runSalaryCommand>[1],
				{ actorId: 9, now: NOW }
			);

			expect(outcome.ok).toBe(false);
			if (outcome.ok) throw new Error('expected invalid input');
			expect(outcome.code).toBe('invalid_input');
			expect(outcome.status).toBe(400);
			expect(outcome.details).toEqual({ fields: [`${field} is invalid`] });
			expect(state.updates).toHaveLength(0);
			expect(state.inserts).toHaveLength(0);
			expect(state.audit).toHaveLength(0);
		}
	});

	it('normalizes copied statutory evidence when revising a legacy row', async () => {
		const state = createState({
			canonical: [
				unusedAgreement({
					employment_state: ' maharashtra ',
					employee_gender: 'fEmAlE',
				}),
			],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-12-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		const revision = state.canonical.find(
			(row) => row.effective_from === '2026-12-01'
		);
		expect(revision?.employment_state).toBe('Maharashtra');
		expect(revision?.employee_gender).toBe('Female');
		expect(state.inserts).toHaveLength(1);
		expect(state.inserts[0].params).toContain('Maharashtra');
		expect(state.inserts[0].params).toContain('Female');
	});
});

describe('salary Contract-to-Payroll conversion (#518)', () => {
	const contractAgreement = (overrides: Row = {}): Row =>
		unusedAgreement({
			salary_type: 'contract',
			pay_basis: 'monthly',
			monthly_earnings: '31500.00',
			...overrides,
		});

	it('revises a Contract agreement to Payroll from the first of a month, preserving the predecessor', async () => {
		const state = createState({
			canonical: [contractAgreement()],
			use: [salaryUseRow({ month: '2026-11-01' })],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-12-01',
				salary_type: 'monthly',
				employer_cost: 31500,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		const predecessor = state.canonical.find(
			(row) => Number(row.id) === AGREEMENT_ID
		);
		const successor = state.canonical.find(
			(row) => row.effective_from === '2026-12-01'
		);
		// The November Contract agreement keeps its stream and terms; its
		// recorded coverage ends the day before the conversion takes effect.
		expect(predecessor?.salary_type).toBe('contract');
		expect(predecessor?.effective_to).toBe('2026-11-30');
		expect(String(predecessor?.monthly_earnings)).toBe('31500.00');
		expect(successor?.salary_type).toBe('monthly');
		expect(state.audit[0].action).toBe('revise');
	});

	it('rejects a mid-month Contract-to-Payroll revision without writing', async () => {
		const state = createState({ canonical: [contractAgreement()] });

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-12-15',
				salary_type: 'monthly',
				employer_cost: 31500,
				std_hours_per_day: 8,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected mid-month conversion conflict');
		expect(outcome.code).toBe('invalid_input');
		expect(outcome.message).toContain('first day of a month');
		expect(state.inserts).toHaveLength(0);
		expect(state.audit).toHaveLength(0);
		expect(state.canonical).toHaveLength(1);
	});

	it('rejects an in-place correction converting a mid-month Contract agreement to Payroll', async () => {
		const state = createState({
			canonical: [contractAgreement({ effective_from: '2026-11-15' })],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'correct',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-11-15',
				salary_type: 'monthly',
				employer_cost: 31500,
				std_hours_per_day: 8,
				pay_basis: 'monthly',
				monthly_earnings: 31500,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected mid-month conversion conflict');
		expect(outcome.code).toBe('invalid_input');
		expect(outcome.message).toContain('first day of a month');
		expect(state.updates).toHaveLength(0);
		expect(state.audit).toHaveLength(0);
		expect(state.canonical[0].salary_type).toBe('contract');
	});
});

describe('salary command core — billing-closed deputation periods (#521)', () => {
	const closedMonth = (overrides: Row = {}): Row => ({
		project_id: 10,
		work_year: 2026,
		work_month: 11,
		month: '2026-11-01',
		...overrides,
	});

	it('refuses an in-place wage correction covering a billing-closed deployed month', async () => {
		// Billing closed first: no payroll use exists yet, but the November
		// agreement is the one covering the closed deputation month, so
		// correcting its wage would reprice the closed period.
		const state = createState({ billingClosed: [closedMonth()] });

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{ ...correctionInput, pay_basis: 'hourly', hourly_wage: 950 },
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected billing-closed conflict');
		expect(outcome.code).toBe('protected');
		expect(outcome.details).toMatchObject({
			reason: 'billing_closed',
			month: '2026-11-01',
			project_id: 10,
		});
		expect(state.updates).toHaveLength(0);
		expect(state.inserts).toHaveLength(0);
		expect(state.audit).toHaveLength(0);
		expect(Number(state.canonical[0].employer_cost)).toBe(26000);
	});

	it('refuses a wage revision taking effect in a billing-closed month', async () => {
		const state = createState({
			billingClosed: [closedMonth({ work_month: 12, month: '2026-12-01' })],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-12-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
				pay_basis: 'hourly',
				hourly_wage: 1100,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error('expected billing-closed conflict');
		expect(outcome.code).toBe('protected');
		expect(outcome.details).toMatchObject({
			reason: 'billing_closed',
			month: '2026-12-01',
		});
		expect(state.inserts).toHaveLength(0);
		expect(state.audit).toHaveLength(0);
		expect(state.canonical).toHaveLength(1);
	});

	it('still corrects a later agreement when only an earlier deployed month is billing-closed', async () => {
		// No false positive: November billing is closed, but the December
		// scheduled agreement does not cover November, so correcting it
		// cannot affect the closed period.
		const state = createState({
			canonical: [
				unusedAgreement({
					effective_from: '2026-11-01',
					effective_to: '2026-11-30',
				}),
				unusedAgreement({
					id: 72,
					effective_from: '2026-12-01',
					effective_to: null,
					employer_cost: '30000.00',
				}),
			],
			billingClosed: [closedMonth()],
		});

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				...correctionInput,
				agreement_id: 72,
				effective_from: '2026-12-01',
				employer_cost: 32000,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		expect(outcome.agreement_id).toBe(72);
		const corrected = state.canonical.find((row) => Number(row.id) === 72);
		const november = state.canonical.find(
			(row) => Number(row.id) === AGREEMENT_ID
		);
		expect(Number(corrected?.employer_cost)).toBe(32000);
		expect(Number(november?.employer_cost)).toBe(26000);
		expect(november?.effective_to).toBe('2026-11-30');
	});

	it('still revises from the month after a billing-closed month', async () => {
		// No false positive: the revision starts 2026-12-01, after the
		// closed November month it must not reprice; November keeps the
		// predecessor agreement and its recorded end.
		const state = createState({ billingClosed: [closedMonth()] });

		const outcome = await runSalaryCommand(
			fakeDb(state),
			{
				operation: 'revise',
				employee_id: EMPLOYEE_ID,
				agreement_id: AGREEMENT_ID,
				expected_timeline_version: 4,
				effective_from: '2026-12-01',
				salary_type: 'monthly',
				employer_cost: 30000,
				std_hours_per_day: 8,
				pay_basis: 'hourly',
				hourly_wage: 1100,
			},
			{ actorId: 9, now: NOW }
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error(outcome.message);
		expect(outcome.agreement_id).toBe(101);
		const predecessor = state.canonical.find(
			(row) => Number(row.id) === AGREEMENT_ID
		);
		expect(predecessor?.effective_to).toBe('2026-11-30');
		expect(Number(predecessor?.employer_cost)).toBe(26000);
		const successor = state.canonical.find((row) => Number(row.id) === 101);
		expect(Number(successor?.hourly_wage)).toBe(1100);
	});
});
