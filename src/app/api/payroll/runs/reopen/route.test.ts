import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantFor } from '../../test-perms';
import { POST } from '@/app/api/payroll/runs/reopen/route';

/**
 * Route contract for #497: authorization before any work, a required reason,
 * and one transaction handed to the reopen command. The cancel-and-redo
 * itself is covered by payroll-reopen.test.ts and its MariaDB proof.
 */
const mocks = vi.hoisted(() => {
	class MockPayrollReopenConflict extends Error {
		status: number;
		body: Record<string, unknown>;

		constructor(status: number, body: Record<string, unknown>) {
			super(String(body.error ?? 'conflict'));
			this.name = 'PayrollReopenConflict';
			this.status = status;
			this.body = body;
		}
	}
	return {
		mockWithTransaction: vi.fn(),
		mockEnsurePermission: vi.fn(),
		mockReopenPayrollRun: vi.fn(),
		MockPayrollReopenConflict,
	};
});

vi.mock('@/utils/database', () => ({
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
vi.mock('@/app/api/payroll/_lib/payroll-reopen', () => ({
	reopenPayrollRun: mocks.mockReopenPayrollRun,
	PayrollReopenConflict: mocks.MockPayrollReopenConflict,
}));

const grant = grantFor(mocks.mockEnsurePermission);

const jsonRequest = (body: unknown) =>
	new Request('http://localhost/api/payroll/runs/reopen', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

const signIn = (isSuperAdmin: boolean) => {
	mocks.mockEnsurePermission.mockResolvedValue({
		authorized: true,
		user: { id: 5, is_super_admin: isSuperAdmin },
	});
};

const SUCCESS = {
	status: 200,
	body: {
		success: true,
		message: 'Payroll Run reopened',
		data: { id: 7, status: 'draft' },
	},
};

describe('payroll reopen API — cancel-and-redo an unpaid run (#497)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockWithTransaction.mockImplementation(async (fn) =>
			fn({ id: 'tx' })
		);
		mocks.mockReopenPayrollRun.mockResolvedValue(SUCCESS);
		signIn(true);
	});

	it('denies a caller without payroll:update', async () => {
		grant('payroll:read');

		const res = await POST(
			jsonRequest({ month: '2026-08-01', reason: 'Wrong Timesheet' })
		);

		expect(res.status).toBe(403);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
		expect(mocks.mockReopenPayrollRun).not.toHaveBeenCalled();
	});

	it('refuses a non-super-admin even with payroll:update, before parsing', async () => {
		signIn(false);

		const res = await POST(jsonRequest({}));

		expect(res.status).toBe(403);
		const body = await res.json();
		expect(body.error).toMatch(/super-admin/i);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('rejects a request without a month before opening a transaction', async () => {
		const res = await POST(jsonRequest({ reason: 'Wrong Timesheet' }));

		expect(res.status).toBe(400);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('requires a non-blank reason before opening a transaction', async () => {
		for (const reason of [undefined, '', '   ']) {
			const res = await POST(jsonRequest({ month: '2026-08-01', reason }));

			expect(res.status).toBe(400);
			const body = await res.json();
			expect(body.error).toMatch(/reason/i);
		}
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('runs the command on one transaction with the trimmed reason and actor', async () => {
		const res = await POST(
			jsonRequest({
				month: '2026-08',
				reason: '  August slips priced from the wrong Timesheet version  ',
			})
		);

		expect(res.status).toBe(200);
		expect(mocks.mockWithTransaction).toHaveBeenCalledTimes(1);
		const [call] = mocks.mockWithTransaction.mock.calls;
		expect(call[1]).toBeUndefined();
		expect(mocks.mockReopenPayrollRun).toHaveBeenCalledWith({
			db: { id: 'tx' },
			month: '2026-08',
			reason: 'August slips priced from the wrong Timesheet version',
			actorId: 5,
		});
		expect(await res.json()).toEqual(SUCCESS.body);
	});

	it('returns the command refusal status and body unchanged', async () => {
		mocks.mockReopenPayrollRun.mockResolvedValue({
			status: 409,
			body: {
				success: false,
				error: 'Cannot reopen August 2026: 1 Payroll Slip is already paid',
				paid_slips: 1,
			},
		});

		const res = await POST(
			jsonRequest({ month: '2026-08-01', reason: 'Wrong Timesheet' })
		);

		expect(res.status).toBe(409);
		expect((await res.json()).paid_slips).toBe(1);
	});

	it('maps a mid-transaction conflict to its rolled-back refusal', async () => {
		mocks.mockReopenPayrollRun.mockRejectedValue(
			new mocks.MockPayrollReopenConflict(409, {
				success: false,
				error:
					'The Timesheet submission is recorded by a different Payroll Slip.',
				code: 'timesheet_reopen_conflict',
			})
		);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', reason: 'Wrong Timesheet' })
		);

		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			code: 'timesheet_reopen_conflict',
		});
	});

	it('reports an unexpected failure as a 500 without leaking the conflict body', async () => {
		mocks.mockReopenPayrollRun.mockRejectedValue(
			new Error('payroll_allocation_events is missing')
		);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', reason: 'Wrong Timesheet' })
		);

		expect(res.status).toBe(500);
		expect(await res.json()).toMatchObject({
			success: false,
			error: 'Failed to reopen the Payroll Run',
		});
	});
});
