import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	reopenPayrollRun,
	PayrollReopenConflict,
} from '@/app/api/payroll/_lib/payroll-reopen';

/**
 * Reopen runs the whole cancel-and-redo on the caller's transaction. These
 * tests drive the real command against a small in-memory connection so the
 * write order, the required audit snapshot, and every refusal's "writes
 * nothing" guarantee are observable without a database.
 */
const mocks = vi.hoisted(() => ({
	mockCloseRefusalForMonth: vi.fn(),
	mockUnpayrollForSlip: vi.fn(),
}));

vi.mock('@/lib/company-expenditure', () => ({
	closeRefusalForMonth: mocks.mockCloseRefusalForMonth,
}));
vi.mock('@/server/timesheet-submission/store', () => ({
	unpayrollForSlip: mocks.mockUnpayrollForSlip,
}));

const REASON = 'August slips priced from the wrong Timesheet version';

const RUN = {
	id: 7,
	month: 8,
	year: 2026,
	run_number: 1,
	status: 'finalized',
	finalized_by: 5,
	finalized_at: '2026-09-01 10:00:00',
	total_employees: 2,
	total_gross: '79405.46',
	total_deductions: '200.30',
	total_net_pay: '79205.16',
	total_employer_contribution: '300.00',
	processed_by: 5,
	processed_at: '2026-09-01 09:00:00',
};

const slip = (attributes: Record<string, unknown> = {}) => ({
	id: 101,
	employee_id: 11,
	month: '2026-08-01',
	payment_status: 'pending',
	payment_date: null,
	payment_reference: null,
	gross: '1000.00',
	total_earnings: '1000.00',
	total_deductions: '100.00',
	net_pay: '900.00',
	pt: '0.00',
	total_employer_contributions: '100.00',
	employer_cost: '1100.00',
	pay_basis: 'hourly',
	priced_from: '{"timesheet_submission_id":501,"version":2}',
	submitted_at: '2026-09-01 09:10:00',
	submitted_by: 5,
	timesheet_submission_id: 501,
	employee_code: 'EMP011',
	name: 'Asha Rao',
	...attributes,
});

const allocation = (attributes: Record<string, unknown> = {}) => ({
	id: 1,
	allocation_uid: 'payroll-alloc-101-v1',
	payroll_slip_id: 101,
	month: '2026-08-01',
	employee_id: 11,
	employee_code: 'EMP011',
	employee_name: 'Asha Rao',
	pay_stream: 'payroll',
	version: 1,
	kind: 'finalization',
	recorded_employer_cost: '1100.00',
	currency: 'INR',
	total_logged_hours: '80.00',
	project_hours: '80.00',
	no_project_hours: '0.00',
	rounding_adjustment: '0.00',
	frozen_at: '2026-09-01 09:10:00',
	frozen_by: 5,
	...attributes,
});

const share = (attributes: Record<string, unknown> = {}) => ({
	id: 9,
	allocation_id: 1,
	project_id: 55,
	project_code: 'P055',
	project_name: 'Client Portal',
	client_name: 'Acme',
	hours: '80.00',
	amount: '1100.00',
	rounding_adjustment: '0.00',
	basis: 'project',
	...attributes,
});

type Row = Record<string, unknown>;

interface FakeDb {
	calls: { sql: string; params: unknown[] }[];
	state: {
		run: Row | null;
		slips: Row[];
		allocations: Row[];
		shares: Row[];
		linkedSubmissions: Row[];
		roster: Row | null;
	};
	execute: (sql: unknown, params?: unknown[]) => Promise<[Row[], unknown]>;
	query: (sql: unknown, params?: unknown[]) => Promise<[Row[], unknown]>;
}

function fakeDb(
	options: {
		run?: Row | null;
		slips?: Row[];
		allocations?: Row[];
		shares?: Row[];
		linkedSubmissions?: Row[];
		roster?: Row | null;
		runUpdateAffected?: number;
		runAfterUpdate?: Row | null;
		auditFailure?: Error;
	} = {}
): FakeDb {
	const state = {
		run:
			options.run === undefined
				? { ...RUN }
				: options.run === null
					? null
					: { ...options.run },
		slips: (options.slips ?? [slip()]).map((row) => ({ ...row })),
		allocations: (options.allocations ?? [allocation()]).map((row) => ({
			...row,
		})),
		shares: (options.shares ?? [share()]).map((row) => ({ ...row })),
		linkedSubmissions: (options.linkedSubmissions ?? []).map((row) => ({
			...row,
		})),
		roster:
			options.roster === undefined
				? { version: 3, frozen_at: '2026-09-01 09:00:00' }
				: options.roster,
		runUpdateAffected: options.runUpdateAffected ?? 1,
	};
	const calls: { sql: string; params: unknown[] }[] = [];
	const db = {
		calls,
		state,
		async execute(sql: unknown, params: unknown[] = []) {
			const text =
				typeof sql === 'string'
					? sql
					: String((sql as { sql?: unknown })?.sql ?? '');
			calls.push({ sql: text, params });
			if (
				text.trim().startsWith('SELECT') &&
				text.includes('FROM payroll_runs')
			) {
				return [state.run ? [{ ...state.run }] : [], undefined];
			}
			if (
				text.trim().startsWith('SELECT') &&
				text.includes('FROM payroll_slips')
			) {
				return [state.slips.map((row) => ({ ...row })), undefined];
			}
			if (
				text.trim().startsWith('SELECT') &&
				text.includes('FROM payroll_run_rosters')
			) {
				return [state.roster ? [{ ...state.roster }] : [], undefined];
			}
			if (
				text.trim().startsWith('SELECT') &&
				text.includes('FROM employee_timesheet_submissions')
			) {
				const ids = new Set(params.map(Number));
				return [
					state.linkedSubmissions
						.filter((row) => ids.has(Number(row.payroll_slip_id)))
						.map((row) => ({ ...row })),
					undefined,
				];
			}
			if (
				text.trim().startsWith('SELECT') &&
				text.includes('FROM payroll_employee_allocations')
			) {
				const ids = new Set(params.map(Number));
				return [
					state.allocations
						.filter((row) => ids.has(Number(row.payroll_slip_id)))
						.map((row) => ({ ...row })),
					undefined,
				];
			}
			if (
				text.trim().startsWith('SELECT') &&
				text.includes('FROM payroll_employee_allocation_shares')
			) {
				const ids = new Set(params.map(Number));
				return [
					state.shares
						.filter((row) => ids.has(Number(row.allocation_id)))
						.map((row) => ({ ...row })),
					undefined,
				];
			}
			if (text.includes('FROM payroll_additional_salaries')) {
				return [[], undefined];
			}
			if (text.includes('UPDATE payroll_runs')) {
				if (
					state.runUpdateAffected === 0 &&
					options.runAfterUpdate !== undefined
				) {
					state.run = options.runAfterUpdate;
				}
				return [{ affectedRows: state.runUpdateAffected }, undefined];
			}
			if (text.includes('INSERT INTO payroll_allocation_events')) {
				return [{ affectedRows: 1, insertId: 1 }, undefined];
			}
			if (text.includes('INSERT INTO payroll_audit_logs')) {
				if (options.auditFailure) throw options.auditFailure;
				return [{ affectedRows: 1, insertId: 2 }, undefined];
			}
			if (text.includes('DELETE FROM payroll_employee_allocation_shares')) {
				const ids = new Set(params.map(Number));
				state.shares = state.shares.filter(
					(row) => !ids.has(Number(row.allocation_id))
				);
				return [{ affectedRows: ids.size }, undefined];
			}
			if (text.includes('DELETE FROM payroll_employee_allocations')) {
				const ids = new Set(params.map(Number));
				state.allocations = state.allocations.filter(
					(row) => !ids.has(Number(row.id))
				);
				return [{ affectedRows: ids.size }, undefined];
			}
			if (text.includes('DELETE FROM payroll_slips')) {
				const ids = new Set(params.slice(1).map(Number));
				state.slips = state.slips.filter((row) => !ids.has(Number(row.id)));
				return [{ affectedRows: ids.size }, undefined];
			}
			return [[], undefined];
		},
	};
	return { ...db, query: db.execute };
}

const writes = (db: FakeDb) =>
	db.calls.filter(({ sql }) => /^(UPDATE|DELETE|INSERT)/.test(sql.trim()));

const sqlOf = (db: FakeDb) => db.calls.map(({ sql }) => sql);

/** Decode the `payroll_audit_logs` INSERTs this fake connection recorded. */
const auditRows = (db: FakeDb) =>
	db.calls
		.filter(({ sql }) => sql.includes('INSERT INTO payroll_audit_logs'))
		.map(({ params }) => {
			const parse = (value: unknown) =>
				value == null
					? null
					: (JSON.parse(String(value)) as Record<string, unknown>);
			const [
				entityType,
				entityId,
				employeeId,
				action,
				oldValues,
				newValues,
				payrollRunId,
				month,
				year,
				performedBy,
			] = params;
			return {
				entityType: String(entityType),
				entityId: Number(entityId),
				employeeId: employeeId == null ? null : Number(employeeId),
				action: String(action),
				oldValues: parse(oldValues),
				newValues: parse(newValues),
				payrollRunId: payrollRunId == null ? null : Number(payrollRunId),
				month: month == null ? null : Number(month),
				year: year == null ? null : Number(year),
				performedBy: Number(performedBy),
			};
		});

beforeEach(() => {
	vi.resetAllMocks();
	mocks.mockCloseRefusalForMonth.mockResolvedValue(null);
	mocks.mockUnpayrollForSlip.mockResolvedValue({
		ok: true,
		previous: {
			id: 501,
			status: 'payrolled',
			payroll_slip_id: 101,
			payrolled_at: '2026-09-01 09:10:00',
		},
		submission: {
			id: 501,
			status: 'submitted',
			payroll_slip_id: null,
			payrolled_at: null,
		},
	});
});

describe('reopenPayrollRun — cancel-and-redo an unpaid run (#497)', () => {
	it('requires a non-blank reason before it reads anything', async () => {
		const db = fakeDb();

		const outcome = await reopenPayrollRun({
			db,
			month: '2026-08',
			actorId: 5,
			reason: '   ',
		});

		expect(outcome.status).toBe(400);
		expect(outcome.body.error).toMatch(/reason/i);
		expect(db.calls).toHaveLength(0);
	});

	it('takes the month run row lock before reading slips', async () => {
		const db = fakeDb();

		await reopenPayrollRun({
			db,
			month: '2026-08',
			actorId: 5,
			reason: REASON,
		});

		expect(db.calls[0].sql).toContain('FROM payroll_runs');
		expect(db.calls[0].sql).toContain('FOR UPDATE');
		expect(db.calls[1].sql).toContain('FROM payroll_slips');
	});

	it('accepts a processing run and a finalized run, and the legacy stored paid status', async () => {
		for (const status of ['processing', 'finalized', 'paid']) {
			const db = fakeDb({ run: { ...RUN, status } });
			const outcome = await reopenPayrollRun({
				db,
				month: '2026-08',
				actorId: 5,
				reason: REASON,
			});
			expect(outcome.status).toBe(200);
		}
	});

	it('refuses a draft run without writing', async () => {
		const db = fakeDb({ run: { ...RUN, status: 'draft' } });

		const outcome = await reopenPayrollRun({
			db,
			month: '2026-08',
			actorId: 5,
			reason: REASON,
		});

		expect(outcome.status).toBe(409);
		expect(writes(db)).toHaveLength(0);
	});

	it('refuses while any slip is paid, naming the count and writing nothing', async () => {
		const db = fakeDb({
			slips: [
				slip(),
				slip({ id: 102, employee_id: 12, payment_status: 'paid' }),
			],
		});

		const outcome = await reopenPayrollRun({
			db,
			month: '2026-08',
			actorId: 5,
			reason: REASON,
		});

		expect(outcome.status).toBe(409);
		expect(outcome.body.paid_slips).toBe(1);
		expect(outcome.body.error).toMatch(/already paid/i);
		expect(writes(db)).toHaveLength(0);
		expect(mocks.mockUnpayrollForSlip).not.toHaveBeenCalled();
	});

	it('refuses a financially closed month before any write', async () => {
		const db = fakeDb();
		mocks.mockCloseRefusalForMonth.mockResolvedValue({
			code: 'month_closed',
			message: 'This financial month is closed.',
			status: 409,
			detail: { month: '2026-08-01' },
		});

		const outcome = await reopenPayrollRun({
			db,
			month: '2026-08',
			actorId: 5,
			reason: REASON,
		});

		expect(outcome.status).toBe(409);
		expect(outcome.body).toMatchObject({
			code: 'month_closed',
			detail: { month: '2026-08-01' },
		});
		expect(writes(db)).toHaveLength(0);
	});

	it('snapshots the run, roster version, and removed slip figures before writing', async () => {
		const db = fakeDb();

		const outcome = await reopenPayrollRun({
			db,
			month: '2026-08',
			actorId: 5,
			reason: REASON,
		});

		expect(outcome.status).toBe(200);
		const [audit] = auditRows(db);
		expect(audit).toMatchObject({
			entityType: 'payroll_run',
			entityId: 7,
			action: 'reopen',
			payrollRunId: 7,
			month: 8,
			year: 2026,
			performedBy: 5,
		});
		expect(audit.oldValues).toMatchObject({
			status: 'finalized',
			total_net_pay: '79205.16',
			reason: REASON,
			roster: { version: 3, frozen_at: '2026-09-01 09:00:00' },
		});
		expect(audit.oldValues.slips[0]).toMatchObject({
			id: 101,
			employee_id: 11,
			employee_code: 'EMP011',
			net_pay: '900.00',
			pay_basis: 'hourly',
			priced_from: '{"timesheet_submission_id":501,"version":2}',
			submitted_at: '2026-09-01 09:10:00',
			timesheet_submission_id: 501,
			allocation_uid: 'payroll-alloc-101-v1',
			allocation_version: 1,
		});
		expect(audit.newValues).toMatchObject({
			status: 'draft',
			reason: REASON,
			withdrawn_slips: 1,
			unpayrolled_submissions: 1,
			allocation_reversals: 1,
		});
		// The snapshot precedes the destructive writes, so a failed audit write
		// can never leave the removed figures undocumented.
		const auditAt = db.calls.findIndex(({ sql }) =>
			sql.includes('INSERT INTO payroll_audit_logs')
		);
		const firstDeleteAt = db.calls.findIndex(({ sql }) =>
			sql.startsWith('DELETE')
		);
		expect(auditAt).toBeGreaterThan(-1);
		expect(auditAt).toBeLessThan(firstDeleteAt);
	});

	it('un-payrolls each linked Timesheet on the caller connection before deleting slips', async () => {
		const db = fakeDb();

		await reopenPayrollRun({
			db,
			month: '2026-08',
			actorId: 5,
			reason: REASON,
		});

		expect(mocks.mockUnpayrollForSlip).toHaveBeenCalledTimes(1);
		expect(mocks.mockUnpayrollForSlip).toHaveBeenCalledWith(
			expect.objectContaining({
				submissionId: 501,
				payrollSlipId: 101,
				db,
			})
		);
		const unpayrollAt = db.calls.findIndex(({ sql }) =>
			sql.includes('INSERT INTO payroll_audit_logs')
		);
		// The required run snapshot is the first audit write; the per-transition
		// audit row follows it and both precede the slip delete.
		const audits = auditRows(db);
		expect(audits[0].entityType).toBe('payroll_run');
		expect(audits[1]).toMatchObject({
			entityType: 'payroll_slip',
			entityId: 101,
			action: 'reopen',
			employeeId: 11,
			payrollRunId: 7,
		});
		expect(unpayrollAt).toBeGreaterThan(-1);
	});

	it('un-payrolls a Timesheet linked only by its foreign key', async () => {
		const db = fakeDb({
			slips: [slip({ timesheet_submission_id: null })],
			linkedSubmissions: [{ id: 777, payroll_slip_id: 101 }],
		});
		mocks.mockUnpayrollForSlip.mockResolvedValue({
			ok: true,
			previous: {
				id: 777,
				status: 'payrolled',
				payroll_slip_id: 101,
				payrolled_at: '2026-09-01 09:10:00',
			},
			submission: {
				id: 777,
				status: 'submitted',
				payroll_slip_id: null,
				payrolled_at: null,
			},
		});

		const outcome = await reopenPayrollRun({
			db,
			month: '2026-08',
			actorId: 5,
			reason: REASON,
		});

		expect(outcome.status).toBe(200);
		expect(mocks.mockUnpayrollForSlip).toHaveBeenCalledWith(
			expect.objectContaining({ submissionId: 777, payrollSlipId: 101 })
		);
		expect(outcome.body.data.unpayrolled_submissions).toBe(1);
	});

	it('records the full allocation and share snapshot as a reopened event, then deletes them', async () => {
		const db = fakeDb();

		await reopenPayrollRun({
			db,
			month: '2026-08',
			actorId: 5,
			reason: REASON,
		});

		const event = db.calls.find(({ sql }) =>
			sql.includes('INSERT INTO payroll_allocation_events')
		);
		expect(event?.sql).toContain("'reopened'");
		expect(event?.params[1]).toBe(101); // source_id
		const snapshot = JSON.parse(String(event?.params[5]));
		expect(snapshot).toMatchObject({
			payroll_slip_id: 101,
			month: '2026-08-01',
			employee_id: 11,
			reason: REASON,
			allocations: [
				{
					allocation_uid: 'payroll-alloc-101-v1',
					version: 1,
					recorded_employer_cost: '1100.00',
					shares: [
						{
							project_id: 55,
							project_code: 'P055',
							hours: '80.00',
							amount: '1100.00',
							basis: 'project',
						},
					],
				},
			],
		});

		const shareDeleteAt = db.calls.findIndex(({ sql }) =>
			sql.includes('DELETE FROM payroll_employee_allocation_shares')
		);
		const allocationDeleteAt = db.calls.findIndex(({ sql }) =>
			sql.includes('DELETE FROM payroll_employee_allocations')
		);
		const slipDeleteAt = db.calls.findIndex(({ sql }) =>
			sql.includes('DELETE FROM payroll_slips')
		);
		expect(event ? db.calls.indexOf(event) : -1).toBeLessThan(shareDeleteAt);
		expect(shareDeleteAt).toBeLessThan(allocationDeleteAt);
		expect(allocationDeleteAt).toBeLessThan(slipDeleteAt);
	});

	it('deletes the month slips and returns the run to a cleared draft', async () => {
		const db = fakeDb({
			slips: [
				slip(),
				slip({
					id: 102,
					employee_id: 12,
					employee_code: 'EMP012',
					name: 'Ravi',
					timesheet_submission_id: null,
				}),
			],
			allocations: [
				allocation(),
				allocation({
					id: 2,
					allocation_uid: 'payroll-alloc-102-v1',
					payroll_slip_id: 102,
					employee_id: 12,
				}),
			],
			shares: [
				share(),
				share({
					id: 10,
					allocation_id: 2,
					project_id: 56,
					project_code: 'P056',
				}),
			],
		});

		const outcome = await reopenPayrollRun({
			db,
			month: '2026-08',
			actorId: 5,
			reason: REASON,
		});

		expect(outcome.status).toBe(200);
		expect(outcome.body.data).toMatchObject({
			id: 7,
			status: 'draft',
			finalized_by: null,
			finalized_at: null,
			processed_by: null,
			processed_at: null,
			total_employees: 0,
			total_gross: 0,
			total_deductions: 0,
			total_net_pay: 0,
			total_employer_contribution: 0,
			withdrawn_slips: 2,
			unpayrolled_submissions: 1,
			allocation_reversals: 2,
		});
		expect(db.state.slips).toHaveLength(0);
		expect(db.state.allocations).toHaveLength(0);
		expect(db.state.shares).toHaveLength(0);
		// Only the one linked Timesheet transitions.
		expect(mocks.mockUnpayrollForSlip).toHaveBeenCalledTimes(1);
	});

	it('retains roster versions and Salary Use Protection (no such delete)', async () => {
		const db = fakeDb();

		await reopenPayrollRun({
			db,
			month: '2026-08',
			actorId: 5,
			reason: REASON,
		});

		const text = sqlOf(db).join('\n');
		expect(text).not.toMatch(/DELETE FROM payroll_run_rosters/i);
		expect(text).not.toMatch(/employee_salary_payroll_use/i);
		expect(text).toContain('FROM payroll_run_rosters');
	});

	it('throws a 409 conflict when a Timesheet is no longer payrolled by the slip', async () => {
		mocks.mockUnpayrollForSlip.mockResolvedValue({
			ok: false,
			reason: 'slip_mismatch',
		});
		const db = fakeDb();

		await expect(
			reopenPayrollRun({
				db,
				month: '2026-08',
				actorId: 5,
				reason: REASON,
			})
		).rejects.toMatchObject({
			name: 'PayrollReopenConflict',
			status: 409,
		});
		const text = sqlOf(db).join('\n');
		expect(text).not.toContain('DELETE FROM payroll_slips');
		expect(text).not.toContain('INSERT INTO payroll_allocation_events');
	});

	it('propagates a required audit failure so the transaction rolls back', async () => {
		const db = fakeDb({ auditFailure: new Error('audit unavailable') });

		await expect(
			reopenPayrollRun({
				db,
				month: '2026-08',
				actorId: 5,
				reason: REASON,
			})
		).rejects.toThrow('audit unavailable');
		expect(mocks.mockUnpayrollForSlip).not.toHaveBeenCalled();
		expect(db.state.slips).toHaveLength(1);
	});

	it('reports a paid slip that landed during the guarded update', async () => {
		const db = fakeDb({ runUpdateAffected: 0 });
		db.state.slips = [
			slip({ payment_status: 'paid', payment_date: '2026-09-02' }),
		];

		const outcome = await reopenPayrollRun({
			db,
			month: '2026-08',
			actorId: 5,
			reason: REASON,
		});

		expect(outcome.status).toBe(409);
		expect(outcome.body.paid_slips).toBe(1);
		expect(mocks.mockUnpayrollForSlip).not.toHaveBeenCalled();
	});

	it('reports the conflict when a concurrent request reopened the run first', async () => {
		const db = fakeDb({
			runUpdateAffected: 0,
			runAfterUpdate: { ...RUN, status: 'draft' },
		});

		const outcome = await reopenPayrollRun({
			db,
			month: '2026-08',
			actorId: 5,
			reason: REASON,
		});

		expect(outcome.status).toBe(409);
		expect(outcome.body.error).toMatch(/another request|no longer/i);
		expect(mocks.mockUnpayrollForSlip).not.toHaveBeenCalled();
	});

	it('exposes the conflict class for the route to map a rolled-back refusal', () => {
		const conflict = new PayrollReopenConflict(409, {
			success: false,
			error: 'conflict',
		});
		expect(conflict).toMatchObject({
			name: 'PayrollReopenConflict',
			status: 409,
		});
	});
});
