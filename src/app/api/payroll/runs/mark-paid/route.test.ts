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

const { POST } = await import('@/app/api/payroll/runs/mark-paid/route');

const grant = grantFor(mocks.mockEnsurePermission);

const FINALIZED_RUN = {
	id: 7,
	month: 8,
	year: 2026,
	run_number: 1,
	status: 'finalized',
};

/** A slip of the month, with the payment columns the batch reads. */
const slip = (overrides: Record<string, unknown>) => ({
	id: 1,
	employee_id: 11,
	payment_status: 'pending',
	payment_date: null,
	payment_reference: null,
	...overrides,
});

/** The deputation stamp generation froze into the slip's snapshot (#520). */
const DEPUTATION = {
	deployment_id: 3,
	project_id: 9,
	report_id: 501,
	report_fingerprint: 'fp-2026-08',
	confirmed_hours: 160,
	work_month: '2026-08-01',
};

/** A deputation slip of the month (stamp present, whatever its hours). */
const deputationSlip = (overrides: Record<string, unknown>) =>
	slip({
		calculation_snapshot: { deputation: { ...DEPUTATION } },
		...overrides,
	});

const jsonRequest = (body: unknown) =>
	new Request('http://localhost/api/payroll/runs/mark-paid', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

const statements = () =>
	mocks.mockExecute.mock.calls.map(([sql]) => String(sql));

/** The audit entries the route wrote, with their columns named. */
const auditRows = () => payrollAuditRows(mocks.mockExecute);

const updates = () =>
	mocks.mockExecute.mock.calls.filter(([sql]) =>
		String(sql).includes('UPDATE payroll_slips')
	);

/** Queue the run lookup and the month's slips, in the order the route asks. */
const monthOf = (run: unknown, slips: unknown[]) => {
	mocks.mockExecute
		.mockResolvedValueOnce([[run], undefined])
		.mockResolvedValueOnce([slips, undefined]);
};

describe('payroll mark-paid API — bulk payment for a finalized month (issue #245)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockDbConnect.mockResolvedValue({
			execute: mocks.mockExecute,
			release: vi.fn(),
		});
		// The batch runs in one transaction on the pooled connection (#514).
		mocks.mockWithTransaction.mockImplementation(
			async (fn: (db: unknown) => Promise<unknown>) =>
				fn(await mocks.mockDbConnect())
		);
		mocks.mockExecute.mockResolvedValue([[], undefined]);
		// The performer the audit entries are attributed to.
		mocks.mockEnsurePermission.mockResolvedValue({
			authorized: true,
			user: { id: 5, is_super_admin: true },
		});
	});

	it('denies a caller without payroll:update', async () => {
		grant('payroll:read');

		const res = await POST(
			jsonRequest({ month: '2026-08-01', payment_date: '2026-08-31' })
		);

		expect(res.status).toBe(403);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('rejects a request without a month', async () => {
		const res = await POST(jsonRequest({ payment_date: '2026-08-31' }));

		expect(res.status).toBe(400);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('rejects a request without a payment date', async () => {
		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.error).toMatch(/payment date/i);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('rejects a payment date that is not a real calendar date', async () => {
		for (const payment_date of ['24-08-2026', '2026-8-1', '2026-02-31']) {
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
				user: { id: 5, is_super_admin: true },
			});

			const res = await POST(
				jsonRequest({ month: '2026-08-01', payment_date })
			);

			expect(res.status, payment_date).toBe(400);
			expect(mocks.mockDbConnect).not.toHaveBeenCalled();
		}
	});

	it('refuses a month that has no Payroll Run yet', async () => {
		mocks.mockExecute.mockResolvedValue([[], undefined]);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', payment_date: '2026-08-31' })
		);

		expect(res.status).toBe(404);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(updates()).toHaveLength(0);
	});

	it('refuses a month whose run is not finalized', async () => {
		monthOf({ ...FINALIZED_RUN, status: 'draft' }, [slip({})]);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', payment_date: '2026-08-31' })
		);

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(body.error).toMatch(/not finalized/i);
		expect(updates()).toHaveLength(0);
		expect(auditRows()).toHaveLength(0);
	});

	it('locks the run row inside the payment transaction (#514)', async () => {
		monthOf(FINALIZED_RUN, [slip({})]);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', payment_date: '2026-08-31' })
		);

		expect(res.status).toBe(200);
		expect(mocks.mockWithTransaction).toHaveBeenCalledTimes(1);
		const runLookup = statements().find((sql) =>
			sql.includes('FROM payroll_runs')
		);
		expect(runLookup).toContain('FOR UPDATE');
	});

	it('marks every slip of the month paid in one action, auditing each one', async () => {
		monthOf(FINALIZED_RUN, [
			slip({ id: 1, employee_id: 11, payment_status: 'pending' }),
			slip({ id: 2, employee_id: 12, payment_status: 'processed' }),
		]);

		const res = await POST(
			jsonRequest({
				month: '2026-08-01',
				payment_date: '2026-08-31',
				payment_reference: 'NEFT-BATCH-42',
			})
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.success).toBe(true);
		expect(body.data).toEqual({
			updated: 2,
			already_paid: 0,
			total_slips: 2,
			is_paid: true,
			deputation_skipped: 0,
		});

		// One write for the whole batch, scoped to the month (both Employee Type
		// streams — a run pays both) and to the eligible slip ids, carrying
		// the batch date and reference.
		expect(updates()).toHaveLength(1);
		expect(updates()[0][1]).toEqual([
			'2026-08-31',
			'NEFT-BATCH-42',
			'2026-08-01',
			1,
			2,
		]);

		// One entry per slip, so a batch is still traceable slip by slip.
		const audits = auditRows();
		expect(audits).toHaveLength(2);
		for (const audit of audits) {
			expect(audit).toMatchObject({
				entityType: 'payroll_slip',
				action: 'update',
				performedBy: 5,
				month: 8,
				year: 2026,
			});
			expect(audit.newValues).toMatchObject({ payment_status: 'paid' });
		}
		expect(audits.map((audit) => audit.entityId)).toEqual([1, 2]);
		expect(audits.map((audit) => audit.employeeId)).toEqual([11, 12]);
	});

	it('binds a null reference when none was supplied so each slip keeps its own', async () => {
		monthOf(FINALIZED_RUN, [slip({ payment_status: 'pending' })]);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', payment_date: '2026-08-31' })
		);

		expect(res.status).toBe(200);
		// The statement's COALESCE is what turns this null into "leave the
		// column alone"; binding anything else would wipe recorded references.
		expect(updates()[0][1]).toEqual(['2026-08-31', null, '2026-08-01', 1]);
	});

	it('skips earlier payments even with a different batch date and reference', async () => {
		monthOf(FINALIZED_RUN, [
			slip({ id: 1, employee_id: 11, payment_status: 'pending' }),
			slip({
				id: 2,
				employee_id: 12,
				payment_status: 'paid',
				payment_date: '2026-08-15',
				payment_reference: 'INDIVIDUAL-12',
			}),
		]);

		const res = await POST(
			jsonRequest({
				month: '2026-08-01',
				payment_date: '2026-08-31',
				payment_reference: 'NEFT-BATCH-42',
			})
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data).toEqual({
			updated: 1,
			already_paid: 1,
			total_slips: 2,
			is_paid: true,
			deputation_skipped: 0,
		});
		const audits = auditRows();
		expect(audits).toHaveLength(1);
		expect(audits[0].entityId).toBe(1);
	});

	it('does not rewrite or audit a fully paid month on a different date', async () => {
		monthOf(FINALIZED_RUN, [
			slip({
				id: 2,
				employee_id: 12,
				payment_status: 'paid',
				payment_date: '2026-08-15',
			}),
		]);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', payment_date: '2026-08-31' })
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data).toMatchObject({
			updated: 0,
			already_paid: 1,
			is_paid: true,
		});
		expect(body.message).not.toContain('2026-08-31');
		expect(updates()).toHaveLength(0);
		expect(auditRows()).toHaveLength(0);
	});

	it('refuses when the run stops being finalized before the write lands', async () => {
		monthOf(FINALIZED_RUN, [slip({ payment_status: 'pending' })]);
		mocks.mockExecute.mockResolvedValueOnce([{ affectedRows: 0 }, undefined]);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', payment_date: '2026-08-31' })
		);

		// The guarded UPDATE matched nothing: a concurrent reopen got there first,
		// so no slip of the now-draft month was paid and nothing is attributed.
		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.error).toMatch(/not finalized/i);
		expect(auditRows()).toHaveLength(0);
	});

	it('reports a finalized month with no slips without writing anything', async () => {
		monthOf(FINALIZED_RUN, []);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', payment_date: '2026-08-31' })
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data).toEqual({
			updated: 0,
			already_paid: 0,
			total_slips: 0,
			is_paid: false,
			deputation_skipped: 0,
		});
		expect(updates()).toHaveLength(0);
		expect(auditRows()).toHaveLength(0);
	});

	it('normalises a short month form before it reaches the queries', async () => {
		monthOf(FINALIZED_RUN, [slip({ payment_status: 'pending' })]);

		const res = await POST(
			jsonRequest({ month: '2026-08', payment_date: '2026-08-31' })
		);

		expect(res.status).toBe(200);
		// '2026-08' would never match payroll_slips.month (a DATE), so the route
		// must compare the normalised first of the month.
		expect(updates()[0][1]).toContain('2026-08-01');
	});

	it('never pays a deputation slip through the regular batch (#520)', async () => {
		monthOf(FINALIZED_RUN, [
			slip({ id: 1, employee_id: 11, payment_status: 'pending' }),
			deputationSlip({ id: 2, employee_id: 12, payment_status: 'pending' }),
		]);

		const res = await POST(
			jsonRequest({
				month: '2026-08-01',
				payment_date: '2026-08-31',
				payment_reference: 'NEFT-BATCH-42',
			})
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		// Only the regular slip changed; the run is not paid while the
		// deputation slip still awaits its separate payout.
		expect(body.data).toEqual({
			updated: 1,
			already_paid: 0,
			total_slips: 2,
			is_paid: false,
			deputation_skipped: 1,
		});
		expect(body.message).toContain('marked paid on 2026-08-31');
		expect(body.message).toContain('deputation');
		// The write is scoped to the regular slip's id alone, and only that
		// slip is audited: the deputation slip was never touched.
		expect(updates()).toHaveLength(1);
		expect(updates()[0][1]).toEqual([
			'2026-08-31',
			'NEFT-BATCH-42',
			'2026-08-01',
			1,
		]);
		const audits = auditRows();
		expect(audits).toHaveLength(1);
		expect(audits[0].entityId).toBe(1);
	});

	it('skips a confirmed-zero deputation slip exactly like a positive one (#520)', async () => {
		monthOf(FINALIZED_RUN, [
			slip({ id: 1, employee_id: 11, payment_status: 'processed' }),
			deputationSlip({
				id: 2,
				employee_id: 12,
				payment_status: 'pending',
				calculation_snapshot: {
					deputation: { ...DEPUTATION, confirmed_hours: 0 },
				},
			}),
			// The same stamp arriving as a JSON string (a text column) is
			// still deputation provenance, not a regular slip.
			deputationSlip({
				id: 3,
				employee_id: 13,
				payment_status: 'hold',
				calculation_snapshot: JSON.stringify({
					deputation: { ...DEPUTATION, confirmed_hours: 0 },
				}),
			}),
		]);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', payment_date: '2026-08-31' })
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data).toEqual({
			updated: 1,
			already_paid: 0,
			total_slips: 3,
			is_paid: false,
			deputation_skipped: 2,
		});
		expect(updates()[0][1]).not.toContain(2);
		expect(updates()[0][1]).not.toContain(3);
		expect(auditRows().map((audit) => audit.entityId)).toEqual([1]);
	});

	it('reports partly-unpaid when every regular slip is paid but a deputation slip is not (#520)', async () => {
		monthOf(FINALIZED_RUN, [
			slip({
				id: 1,
				employee_id: 11,
				payment_status: 'paid',
				payment_date: '2026-08-15',
				payment_reference: 'INDIVIDUAL-11',
			}),
			slip({ id: 2, employee_id: 12, payment_status: 'pending' }),
			deputationSlip({ id: 3, employee_id: 13, payment_status: 'pending' }),
		]);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', payment_date: '2026-08-31' })
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		// Every regular slip is now paid, but the run as a whole is not:
		// the deputation slip was left for its separate payout.
		expect(body.data).toEqual({
			updated: 1,
			already_paid: 1,
			total_slips: 3,
			is_paid: false,
			deputation_skipped: 1,
		});
	});

	it('says no regular slip is outstanding when only deputation slips remain (#520)', async () => {
		monthOf(FINALIZED_RUN, [
			slip({
				id: 1,
				employee_id: 11,
				payment_status: 'paid',
				payment_date: '2026-08-15',
			}),
			deputationSlip({ id: 2, employee_id: 12, payment_status: 'pending' }),
		]);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', payment_date: '2026-08-31' })
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data).toEqual({
			updated: 0,
			already_paid: 1,
			total_slips: 2,
			is_paid: false,
			deputation_skipped: 1,
		});
		// The no-eligible case must not claim the whole month was already
		// paid, and must not write or audit anything.
		expect(body.message).toMatch(/No regular Payroll Slips/);
		expect(body.message).not.toContain('Every Payroll Slip');
		expect(body.message).not.toContain('2026-08-31');
		expect(updates()).toHaveLength(0);
		expect(auditRows()).toHaveLength(0);
	});

	it('reports the run paid once deputation slips were paid through their own payout (#520)', async () => {
		monthOf(FINALIZED_RUN, [
			slip({ id: 1, employee_id: 11, payment_status: 'pending' }),
			deputationSlip({
				id: 2,
				employee_id: 12,
				payment_status: 'paid',
				payment_date: '2026-09-10',
				payment_reference: 'DEP-PAYOUT-12',
			}),
		]);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', payment_date: '2026-08-31' })
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data).toEqual({
			updated: 1,
			already_paid: 1,
			total_slips: 2,
			is_paid: true,
			deputation_skipped: 0,
		});
		expect(auditRows().map((audit) => audit.entityId)).toEqual([1]);
	});

	it('still pays legacy slips recorded before deputation stamps existed (#520)', async () => {
		monthOf(FINALIZED_RUN, [
			slip({
				id: 1,
				employee_id: 11,
				payment_status: 'pending',
				calculation_snapshot: null,
			}),
			slip({
				id: 2,
				employee_id: 12,
				payment_status: 'pending',
				calculation_snapshot: { version: 1, pay_terms: { basis: 'monthly' } },
			}),
		]);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', payment_date: '2026-08-31' })
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data).toEqual({
			updated: 2,
			already_paid: 0,
			total_slips: 2,
			is_paid: true,
			deputation_skipped: 0,
		});
		expect(auditRows().map((audit) => audit.entityId)).toEqual([1, 2]);
	});
});
