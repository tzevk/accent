import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantFor } from '../../test-perms';
import { payrollAuditRows } from '../../audit-rows';

const mocks = vi.hoisted(() => ({
	mockDbConnect: vi.fn(),
	mockWithTransaction: vi.fn(),
	mockEnsurePermission: vi.fn(),
	mockExecute: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	dbConnect: mocks.mockDbConnect,
	withTransaction: mocks.mockWithTransaction,
}));
vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: mocks.mockEnsurePermission,
	RESOURCES: { PAYROLL: 'payroll' },
	PERMISSIONS: {
		READ: 'read',
		CREATE: 'create',
		UPDATE: 'update',
		DELETE: 'delete',
	},
}));

// Dynamic import after the hoisted vi.mock registrations, the established
// payroll route-test pattern: the route must load against the mocked
// database and permission gate, never the real modules.
const { GET, POST } =
	await import('@/app/api/payroll/runs/deputation-payout/route');

const grant = grantFor(mocks.mockEnsurePermission);

const FINALIZED_RUN = {
	id: 7,
	month: 8,
	year: 2026,
	run_number: 1,
	status: 'finalized',
};

/** The deputation stamp generation froze into the slip's snapshot (#520). */
const DEPUTATION = {
	deployment_id: 3,
	project_id: 9,
	report_id: 501,
	report_fingerprint: 'fp-2026-08',
	confirmed_hours: 160,
	work_month: '2026-08-01',
};

const slip = (overrides: Record<string, unknown>) => ({
	id: 1,
	employee_id: 11,
	payment_status: 'pending',
	payment_date: null,
	payment_reference: null,
	net_pay: '5000.00',
	total_earnings: '6000.00',
	gross: '6000.00',
	total_deductions: '1000.00',
	basic: '6000.00',
	da: '0.00',
	da_used: '0.00',
	name: 'Asha Rao',
	employee_code: 'EMP011',
	calculation_snapshot: null,
	...overrides,
});

const deputationSlip = (
	overrides: Record<string, unknown>,
	stamp: Record<string, unknown> = DEPUTATION
) =>
	slip({
		calculation_snapshot: { deputation: { ...stamp } },
		...overrides,
	});

const receiptRow = (overrides: Record<string, unknown> = {}) => ({
	project_id: 9,
	month: '2026-08-01',
	receipt_date: '2026-09-05',
	reference: 'CLIENT-RECEIPT-9',
	recorded_by: 3,
	recorded_at: '2026-09-05 10:00:00',
	...overrides,
});

const jsonRequest = (body: unknown, path = '') =>
	new Request(`http://localhost/api/payroll/runs/deputation-payout${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

const statements = () =>
	mocks.mockExecute.mock.calls.map(([sql]) => String(sql));

const updates = () =>
	mocks.mockExecute.mock.calls.filter(([sql]) =>
		String(sql).includes('UPDATE payroll_slips')
	);

const auditRows = () => payrollAuditRows(mocks.mockExecute);

/** Queue one receipt read answer per distinct project the payout asks about. */
const queueReceipts = (receipts: unknown[][]) => {
	for (const rows of receipts) {
		mocks.mockExecute.mockResolvedValueOnce([rows, undefined]);
	}
};

/** Queue the slips read, then the receipt reads in project order. */
const queueSlips = (slips: unknown[], receipts: unknown[][] = []) => {
	mocks.mockExecute.mockResolvedValueOnce([slips, undefined]);
	queueReceipts(receipts);
};

/** Queue the run lock, the slips read and the receipt reads. */
const queueMonth = (
	run: unknown,
	slips: unknown[],
	receipts: unknown[][] = []
) => {
	mocks.mockExecute.mockResolvedValueOnce([run ? [run] : [], undefined]);
	queueSlips(slips, receipts);
};

const payoutBody = (overrides: Record<string, unknown> = {}) => ({
	month: '2026-08-01',
	payment_date: '2026-09-10',
	payment_reference: 'DEP-PAYOUT-42',
	acknowledged: true,
	slip_ids: [2],
	...overrides,
});

describe('deputation payout API — separate payout gated on client receipt (#522)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockDbConnect.mockResolvedValue({
			execute: mocks.mockExecute,
			release: vi.fn(),
		});
		mocks.mockWithTransaction.mockImplementation(
			async (fn: (db: unknown) => Promise<unknown>) =>
				fn(await mocks.mockDbConnect())
		);
		mocks.mockExecute.mockResolvedValue([[], undefined]);
		mocks.mockEnsurePermission.mockResolvedValue({
			authorized: true,
			user: { id: 5, is_super_admin: true },
		});
	});

	it('denies a GET caller without payroll:read', async () => {
		grant('payroll:update');

		const res = await GET(
			new Request(
				'http://localhost/api/payroll/runs/deputation-payout?month=2026-08-01'
			)
		);

		expect(res.status).toBe(403);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('denies a POST caller without payroll:update', async () => {
		grant('payroll:read');

		const res = await POST(jsonRequest(payoutBody()));

		expect(res.status).toBe(403);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('rejects a GET without a month before touching the database', async () => {
		const res = await GET(
			new Request('http://localhost/api/payroll/runs/deputation-payout')
		);

		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body).toMatchObject({ success: false, code: 'invalid_month' });
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('projects eligible, awaiting receipt and unpayable slips with paid count', async () => {
		queueMonth(
			FINALIZED_RUN,
			[
				slip({
					id: 1,
					employee_id: 11,
					name: 'Regular One',
					employee_code: 'EMP011',
				}),
				deputationSlip({
					id: 2,
					employee_id: 12,
					name: 'Receipted Two',
					employee_code: 'EMP012',
				}),
				deputationSlip(
					{
						id: 3,
						employee_id: 13,
						name: 'Awaiting Three',
						employee_code: 'EMP013',
					},
					{ ...DEPUTATION, project_id: 10, deployment_id: 4 }
				),
				deputationSlip(
					{
						id: 4,
						employee_id: 14,
						name: 'Zero Four',
						employee_code: 'EMP014',
					},
					{
						...DEPUTATION,
						project_id: 11,
						deployment_id: 5,
						confirmed_hours: 0,
					}
				),
				deputationSlip(
					{
						id: 5,
						employee_id: 15,
						name: 'Malformed Five',
						employee_code: 'EMP015',
					},
					{ ...DEPUTATION, project_id: 'not-a-project' }
				),
				deputationSlip(
					{
						id: 6,
						employee_id: 16,
						name: 'Paid Six',
						employee_code: 'EMP016',
						payment_status: 'paid',
						payment_date: '2026-09-01',
					},
					{ ...DEPUTATION, project_id: 12, deployment_id: 6 }
				),
				deputationSlip(
					{
						id: 7,
						employee_id: 17,
						name: 'Wrong Month Seven',
						employee_code: 'EMP017',
					},
					{ ...DEPUTATION, work_month: '2026-07-01' }
				),
			],
			// Project 9 has its exact-month receipt; project 10 (wrong/no
			// receipt for this month) has none. Zero, paid and malformed
			// slips never ask the receipts table.
			[[receiptRow()], []]
		);
		mocks.mockExecute.mockResolvedValueOnce([
			[{ project_id: 10, name: 'Manpower on Deputation' }],
			undefined,
		]);

		const res = await GET(
			new Request(
				'http://localhost/api/payroll/runs/deputation-payout?month=2026-08-01'
			)
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.success).toBe(true);
		expect(body.data.eligible).toEqual([
			{ id: 2, name: 'Receipted Two', employee_code: 'EMP012', net_pay: 5000 },
			{ id: 4, name: 'Zero Four', employee_code: 'EMP014', net_pay: 5000 },
		]);
		expect(body.data.awaiting_receipt).toEqual([
			{
				id: 3,
				name: 'Awaiting Three',
				employee_code: 'EMP013',
				net_pay: 5000,
				project_id: 10,
				project_name: 'Manpower on Deputation',
			},
		]);
		expect(body.data.unpayable.map((row: { id: number }) => row.id)).toEqual([
			5, 7,
		]);
		expect(body.data.paid_count).toBe(1);
	});

	it('unlocks every employee slip on a project with one project/month receipt', async () => {
		queueMonth(
			FINALIZED_RUN,
			[
				deputationSlip(
					{
						id: 21,
						employee_id: 21,
						name: 'Asha Rao',
						employee_code: 'EMP021',
					},
					{ ...DEPUTATION, project_id: 11, deployment_id: 7 }
				),
				deputationSlip(
					{
						id: 22,
						employee_id: 22,
						name: 'Ravi Kumar',
						employee_code: 'EMP022',
					},
					{ ...DEPUTATION, project_id: 11, deployment_id: 8 }
				),
			],
			[[receiptRow({ project_id: 11, reference: 'CLIENT-RECEIPT-11' })]]
		);

		const res = await GET(
			new Request(
				'http://localhost/api/payroll/runs/deputation-payout?month=2026-08-01'
			)
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.eligible.map((row: { id: number }) => row.id)).toEqual([
			21, 22,
		]);
		expect(body.data.awaiting_receipt).toEqual([]);
		expect(
			statements().filter((sql) => sql.includes('client_payment_receipts'))
				.length
		).toBe(1);
	});

	it('never projects eligible slips for a draft run, receipt or zero hours notwithstanding', async () => {
		queueMonth(
			{ ...FINALIZED_RUN, status: 'draft' },
			[
				deputationSlip({
					id: 2,
					employee_id: 12,
					name: 'Receipted Two',
					employee_code: 'EMP012',
				}),
				deputationSlip(
					{
						id: 3,
						employee_id: 13,
						name: 'Awaiting Three',
						employee_code: 'EMP013',
					},
					{ ...DEPUTATION, project_id: 10, deployment_id: 4 }
				),
				deputationSlip(
					{
						id: 4,
						employee_id: 14,
						name: 'Zero Four',
						employee_code: 'EMP014',
					},
					{
						...DEPUTATION,
						project_id: 11,
						deployment_id: 5,
						confirmed_hours: 0,
					}
				),
			],
			// Project 9 has its receipt; project 10 has none.
			[[receiptRow()], []]
		);

		const res = await GET(
			new Request(
				'http://localhost/api/payroll/runs/deputation-payout?month=2026-08-01'
			)
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.eligible).toEqual([]);
		expect(
			body.data.awaiting_receipt.map((row: { id: number }) => row.id)
		).toEqual([3]);
		// Receipted and zero-hour slips are named as not payable while the
		// run is a draft — the POST would refuse them the same way.
		expect(body.data.unpayable.map((row: { id: number }) => row.id)).toEqual([
			2, 4,
		]);
		expect(body.data.paid_count).toBe(0);
	});

	it('never projects eligible slips when no Payroll Run exists', async () => {
		queueMonth(null, [
			deputationSlip(
				{
					id: 4,
					employee_id: 14,
					name: 'Zero Four',
					employee_code: 'EMP014',
				},
				{
					...DEPUTATION,
					project_id: 11,
					deployment_id: 5,
					confirmed_hours: 0,
				}
			),
		]);

		const res = await GET(
			new Request(
				'http://localhost/api/payroll/runs/deputation-payout?month=2026-08-01'
			)
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.eligible).toEqual([]);
		expect(body.data.unpayable.map((row: { id: number }) => row.id)).toEqual([
			4,
		]);
	});

	it('refuses a payout without explicit acknowledgement', async () => {
		for (const acknowledged of [undefined, false, 'true']) {
			vi.resetAllMocks();
			mocks.mockDbConnect.mockResolvedValue({
				execute: mocks.mockExecute,
				release: vi.fn(),
			});
			mocks.mockWithTransaction.mockImplementation(
				async (fn: (db: unknown) => Promise<unknown>) =>
					fn(await mocks.mockDbConnect())
			);
			mocks.mockEnsurePermission.mockResolvedValue({
				authorized: true,
				user: { id: 5 },
			});

			const res = await POST(jsonRequest(payoutBody({ acknowledged })));

			expect(res.status, String(acknowledged)).toBe(400);
			const body = await res.json();
			expect(body.code).toBe('acknowledgement_required');
			expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
		}
	});

	it('refuses a payment date that is not a real calendar date', async () => {
		const res = await POST(
			jsonRequest(payoutBody({ payment_date: '2026-02-31' }))
		);

		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.code).toBe('invalid_payment_date');
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('refuses a payout without slip ids or with unknown fields', async () => {
		const missing = await POST(
			jsonRequest(payoutBody({ slip_ids: undefined }))
		);
		expect(missing.status).toBe(400);
		expect((await missing.json()).code).toBe('invalid_input');

		const unknown = await POST(jsonRequest(payoutBody({ amount: 5000 })));
		expect(unknown.status).toBe(400);
		expect((await unknown.json()).code).toBe('unknown_field');
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('refuses a month with no Payroll Run', async () => {
		queueMonth(null, []);

		const res = await POST(jsonRequest(payoutBody()));

		expect(res.status).toBe(404);
		const body = await res.json();
		expect(body).toMatchObject({
			success: false,
			code: 'payroll_run_not_found',
		});
		expect(statements()).toHaveLength(1);
		expect(updates()).toHaveLength(0);
		expect(auditRows()).toHaveLength(0);
	});

	it('refuses a month whose run is not finalized', async () => {
		queueMonth({ ...FINALIZED_RUN, status: 'draft' }, [
			deputationSlip({ id: 2 }),
		]);

		const res = await POST(jsonRequest(payoutBody()));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.code).toBe('payroll_run_not_finalized');
		expect(statements()).toHaveLength(1);
		expect(updates()).toHaveLength(0);
		expect(auditRows()).toHaveLength(0);
	});

	it('pays exactly the acknowledged eligible slips under the run lock, auditing each', async () => {
		queueMonth(
			FINALIZED_RUN,
			[
				slip({ id: 1, employee_id: 11 }),
				deputationSlip({ id: 2, employee_id: 12 }),
				deputationSlip(
					{ id: 3, employee_id: 13 },
					{ ...DEPUTATION, project_id: 10, deployment_id: 4 }
				),
				deputationSlip(
					{ id: 4, employee_id: 14 },
					{
						...DEPUTATION,
						project_id: 11,
						deployment_id: 5,
						confirmed_hours: 0,
					}
				),
				deputationSlip(
					{
						id: 6,
						employee_id: 16,
						payment_status: 'paid',
						payment_date: '2026-09-01',
						payment_reference: 'DEP-PAYOUT-6',
					},
					{ ...DEPUTATION, project_id: 12, deployment_id: 6 }
				),
			],
			[[receiptRow()], []]
		);
		mocks.mockExecute.mockResolvedValueOnce([{ affectedRows: 2 }, undefined]);

		const res = await POST(jsonRequest(payoutBody({ slip_ids: [4, 2] })));

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data).toEqual({
			month: '2026-08-01',
			updated: 2,
			already_paid: 0,
			paid_count: 3,
			is_paid: false,
			slip_ids: [2, 4],
		});

		// The run row lock came first, inside the payment transaction.
		expect(mocks.mockWithTransaction).toHaveBeenCalledTimes(1);
		const runLookup = statements().find((sql) =>
			sql.includes('FROM payroll_runs')
		);
		expect(runLookup).toContain('FOR UPDATE');

		// One guarded write for exactly the eligible ids (order-independent
		// acknowledgement), scoped to the month and the batch date/reference.
		// The regular slip, the awaiting slip and the already-paid slip are
		// never in it.
		expect(updates()).toHaveLength(1);
		expect(updates()[0][1]).toEqual([
			'2026-09-10',
			'DEP-PAYOUT-42',
			'2026-08-01',
			2,
			4,
		]);

		const audits = auditRows();
		expect(audits.map((audit) => audit.entityId)).toEqual([2, 4]);
		for (const audit of audits) {
			expect(audit).toMatchObject({
				entityType: 'payroll_slip',
				action: 'update',
				performedBy: 5,
				month: 8,
				year: 2026,
			});
			expect(audit.oldValues).toMatchObject({ payment_status: 'pending' });
			expect(audit.newValues).toMatchObject({
				payment_status: 'paid',
				payment_date: '2026-09-10',
				payment_reference: 'DEP-PAYOUT-42',
			});
		}
	});

	it('binds a null reference when none was supplied, keeping each slip reference', async () => {
		queueMonth(FINALIZED_RUN, [
			deputationSlip(
				{ id: 4, employee_id: 14, payment_reference: 'KEEP-ME' },
				{ ...DEPUTATION, confirmed_hours: 0 }
			),
		]);
		mocks.mockExecute.mockResolvedValueOnce([{ affectedRows: 1 }, undefined]);

		const res = await POST(
			jsonRequest(
				payoutBody({
					month: '2026-08',
					slip_ids: [4],
					payment_reference: undefined,
				})
			)
		);

		expect(res.status).toBe(200);
		// Short month normalised to the slip month; null reference binds so
		// COALESCE leaves the slip's own reference alone, audit included.
		expect(updates()[0][1]).toEqual(['2026-09-10', null, '2026-08-01', 4]);
		expect(auditRows()[0].newValues).toMatchObject({
			payment_reference: 'KEEP-ME',
		});
	});

	it('refuses a subset list as stale consent without writing', async () => {
		queueMonth(
			FINALIZED_RUN,
			[
				deputationSlip({ id: 2, employee_id: 12 }),
				deputationSlip(
					{ id: 4, employee_id: 14 },
					{
						...DEPUTATION,
						project_id: 11,
						deployment_id: 5,
						confirmed_hours: 0,
					}
				),
			],
			[[receiptRow()]]
		);

		const res = await POST(jsonRequest(payoutBody({ slip_ids: [2] })));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.code).toBe('deputation_payout_stale');
		expect(body.error).toMatch(/list has changed/i);
		expect(updates()).toHaveLength(0);
		expect(auditRows()).toHaveLength(0);
	});

	it('cannot pay a positive-hours slip before its exact receipt arrives', async () => {
		queueMonth(
			FINALIZED_RUN,
			[deputationSlip({ id: 2, employee_id: 12 })],
			[[]]
		);

		const res = await POST(jsonRequest(payoutBody({ slip_ids: [2] })));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.code).toBe('deputation_payout_stale');
		expect(body.error).toMatch(/eligible/i);
		expect(updates()).toHaveLength(0);
		expect(auditRows()).toHaveLength(0);
	});

	it('cannot pay a malformed-stamp slip through the payout', async () => {
		queueMonth(FINALIZED_RUN, [
			deputationSlip(
				{ id: 4, employee_id: 14 },
				{ ...DEPUTATION, confirmed_hours: 0 }
			),
			deputationSlip(
				{ id: 5, employee_id: 15 },
				{ ...DEPUTATION, project_id: 'not-a-project' }
			),
		]);

		const res = await POST(jsonRequest(payoutBody({ slip_ids: [4, 5] })));

		expect(res.status).toBe(409);
		expect((await res.json()).code).toBe('deputation_payout_stale');
		expect(updates()).toHaveLength(0);
		expect(auditRows()).toHaveLength(0);
	});

	it('replays a repeated all-paid request without rewriting dates, references or audits', async () => {
		queueMonth(FINALIZED_RUN, [
			slip({
				id: 1,
				employee_id: 11,
				payment_status: 'paid',
				payment_date: '2026-08-15',
				payment_reference: 'REGULAR-11',
			}),
			deputationSlip({
				id: 2,
				employee_id: 12,
				payment_status: 'paid',
				payment_date: '2026-09-01',
				payment_reference: 'DEP-PAYOUT-2',
			}),
			deputationSlip(
				{
					id: 4,
					employee_id: 14,
					payment_status: 'paid',
					payment_date: '2026-09-01',
					payment_reference: 'DEP-PAYOUT-4',
				},
				{ ...DEPUTATION, project_id: 11, deployment_id: 5, confirmed_hours: 0 }
			),
		]);

		const res = await POST(
			jsonRequest(
				payoutBody({
					slip_ids: [2, 4],
					payment_date: '2026-10-01',
					payment_reference: 'DIFFERENT-REFERENCE',
				})
			)
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data).toEqual({
			month: '2026-08-01',
			updated: 0,
			already_paid: 2,
			paid_count: 2,
			is_paid: true,
			slip_ids: [],
		});
		expect(updates()).toHaveLength(0);
		expect(auditRows()).toHaveLength(0);
	});

	it('refuses an old paid list once the eligible scope has changed', async () => {
		queueMonth(FINALIZED_RUN, [
			deputationSlip({
				id: 2,
				employee_id: 12,
				payment_status: 'paid',
				payment_date: '2026-09-01',
				payment_reference: 'DEP-PAYOUT-2',
			}),
			deputationSlip(
				{ id: 4, employee_id: 14 },
				{ ...DEPUTATION, project_id: 11, deployment_id: 5, confirmed_hours: 0 }
			),
		]);

		const res = await POST(jsonRequest(payoutBody({ slip_ids: [2] })));

		expect(res.status).toBe(409);
		expect((await res.json()).code).toBe('deputation_payout_stale');
		expect(updates()).toHaveLength(0);
		expect(auditRows()).toHaveLength(0);
	});
});
