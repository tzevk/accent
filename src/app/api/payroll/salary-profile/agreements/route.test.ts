import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';
import { PayrollAgreementError } from '@/server/payroll-agreements';

const mocks = vi.hoisted(() => ({
	mockEnsurePermission: vi.fn(),
	mockWithDb: vi.fn(),
	mockWithTransaction: vi.fn(),
	mockReadPayrollAgreements: vi.fn(),
	mockRunPayrollAgreementCommand: vi.fn(),
	mockGetPermissionsFor: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	withDb: mocks.mockWithDb,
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
vi.mock('@/utils/permissions', () => ({
	getPermissionsFor: mocks.mockGetPermissionsFor,
}));
// Keep the real command schema and error class; fake only the IO functions.
vi.mock('@/server/payroll-agreements', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('@/server/payroll-agreements')>();
	return {
		...actual,
		readPayrollAgreements: mocks.mockReadPayrollAgreements,
		runPayrollAgreementCommand: mocks.mockRunPayrollAgreementCommand,
	};
});

// Dynamic import after the hoisted mocks.
const { GET, POST } =
	await import('@/app/api/payroll/salary-profile/agreements/route');

const connection = { execute: vi.fn() };

const AGREEMENT = {
	id: 5,
	employeeId: 11,
	legacyProfileId: 71,
	legacySnapshot: { employer_cost: '27500.00' },
	effectiveFrom: '2026-11-01',
	effectiveTo: null,
	isEligible: true,
	terms: null,
	reviewedAt: null,
	reviewedBy: null,
	version: 1,
};

const getRequest = (query = 'employee_id=11') =>
	new Request(
		`http://localhost/api/payroll/salary-profile/agreements?${query}`
	);

const postRequest = (body: unknown) =>
	new Request('http://localhost/api/payroll/salary-profile/agreements', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

describe('payroll agreements route (#501)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockWithDb.mockImplementation(async (fn: (db: unknown) => unknown) =>
			fn(connection)
		);
		mocks.mockWithTransaction.mockImplementation(
			async (fn: (db: unknown) => unknown) => fn(connection)
		);
		mocks.mockEnsurePermission.mockImplementation(async () => ({
			authorized: true,
			user: { id: 9 },
		}));
		mocks.mockGetPermissionsFor.mockReturnValue(['read', 'update']);
		mocks.mockReadPayrollAgreements.mockResolvedValue([AGREEMENT]);
		mocks.mockRunPayrollAgreementCommand.mockResolvedValue({
			operation: 'copy',
			copied: 1,
		});
	});

	it('reads agreements for payroll:read and reports update availability', async () => {
		const response = await GET(getRequest());

		expect(response.status).toBe(200);
		expect(mocks.mockEnsurePermission).toHaveBeenCalledWith(
			expect.any(Request),
			'payroll',
			'read'
		);
		expect(mocks.mockReadPayrollAgreements).toHaveBeenCalledWith(
			connection,
			11
		);
		await expect(response.json()).resolves.toEqual({
			success: true,
			data: { agreements: [AGREEMENT], canUpdate: true },
		});
	});

	it('denies a reader without payroll:read and never opens the database', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
		);

		const response = await GET(getRequest());

		expect(response.status).toBe(403);
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
	});

	it('rejects a missing or malformed employee id before the database', async () => {
		expect((await GET(getRequest(''))).status).toBe(400);
		expect((await GET(getRequest('employee_id=abc'))).status).toBe(400);
		expect((await GET(getRequest('employee_id=-1'))).status).toBe(400);
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
	});

	it('runs a copy command in the salary write transaction with the session actor', async () => {
		const stray = await POST(
			postRequest({ operation: 'copy', employeeId: 11, performed_by: 999 })
		);
		// strictObject rejects the stray performed_by field before any write.
		expect(stray.status).toBe(400);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();

		const copied = await POST(
			postRequest({ operation: 'copy', employeeId: 11 })
		);
		expect(copied.status).toBe(200);
		expect(mocks.mockEnsurePermission).toHaveBeenCalledWith(
			expect.any(Request),
			'payroll',
			'update'
		);
		expect(mocks.mockWithTransaction).toHaveBeenCalledWith(
			expect.any(Function),
			{
				isolation: SALARY_WRITE_ISOLATION,
			}
		);
		expect(mocks.mockRunPayrollAgreementCommand).toHaveBeenCalledWith(
			connection,
			{ operation: 'copy', employeeId: 11 },
			9
		);
		await expect(copied.json()).resolves.toEqual({
			success: true,
			data: { operation: 'copy', copied: 1 },
		});
	});

	it('denies a writer without payroll:update', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
		);

		const response = await POST(
			postRequest({ operation: 'copy', employeeId: 11 })
		);

		expect(response.status).toBe(403);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('refuses a write when the session has no performer identity', async () => {
		mocks.mockEnsurePermission.mockResolvedValue({
			authorized: true,
			user: null,
		});

		const response = await POST(
			postRequest({ operation: 'copy', employeeId: 11 })
		);

		expect(response.status).toBe(401);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('rejects terms without explicit pay before opening a transaction', async () => {
		const response = await POST(
			postRequest({
				operation: 'review',
				employeeId: 11,
				target: { id: 5, version: 1 },
				effectiveFrom: '2026-11-01',
				effectiveTo: null,
				terms: { payBasis: 'monthly', payStream: 'payroll', components: [] },
			})
		);

		expect(response.status).toBe(400);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('rejects an invalid component formula before opening a transaction', async () => {
		const flags = {
			statistical: false,
			excludeFromTotal: false,
			variableBasedOnTaxableSalary: false,
			removeIfZero: false,
			roundToInteger: false,
		};
		const response = await POST(
			postRequest({
				operation: 'review',
				employeeId: 11,
				target: { id: 5, version: 1 },
				effectiveFrom: '2026-11-01',
				effectiveTo: null,
				terms: {
					payBasis: 'monthly',
					payStream: 'payroll',
					components: [
						{
							code: 'basic',
							kind: 'earning',
							amountKind: 'fixed',
							amount: '1000.00',
							proration: 'payment_days',
							...flags,
							precision: 2,
						},
						{
							code: 'hra',
							kind: 'earning',
							amountKind: 'formula',
							formula: 'nope * 2',
							proration: 'fixed',
							...flags,
							precision: 2,
						},
					],
				},
			})
		);

		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toMatchObject({
			success: false,
			error: expect.stringMatching(/Unknown reference "nope"/),
		});
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('maps a domain refusal to its own status and message', async () => {
		mocks.mockRunPayrollAgreementCommand.mockRejectedValue(
			new PayrollAgreementError(
				409,
				'Copy the previous Salary Profiles before saving new terms.'
			)
		);

		const response = await POST(
			postRequest({
				operation: 'review',
				employeeId: 11,
				target: null,
				effectiveFrom: '2026-12-01',
				effectiveTo: null,
				terms: {
					payBasis: 'monthly',
					payStream: 'payroll',
					components: [
						{
							code: 'basic',
							kind: 'earning',
							amount: '100.00',
							proration: 'payment_days',
						},
					],
				},
			})
		);

		expect(response.status).toBe(409);
		await expect(response.json()).resolves.toEqual({
			success: false,
			error: 'Copy the previous Salary Profiles before saving new terms.',
		});
	});
});
