import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { PayrollCalculationSettingsError } from '@/server/payroll/calculation-settings';

const mocks = vi.hoisted(() => ({
	mockEnsurePermission: vi.fn(),
	mockWithDb: vi.fn(),
	mockListPayrollCalculationSettings: vi.fn(),
	mockRecordPayrollCalculationSettings: vi.fn(),
	mockGetPermissionsFor: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	withDb: mocks.mockWithDb,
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
vi.mock('@/server/payroll/calculation-settings', async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import('@/server/payroll/calculation-settings')
		>();
	return {
		...actual,
		listPayrollCalculationSettings: mocks.mockListPayrollCalculationSettings,
		recordPayrollCalculationSettings:
			mocks.mockRecordPayrollCalculationSettings,
	};
});

const { GET, POST } =
	await import('@/app/api/payroll/calculation-settings/route');

const connection = { execute: vi.fn() };

const RECORDED = {
	id: 11,
	version: 1,
	effectiveFrom: '2027-01-01',
	effectiveTo: null,
	payrollBasedOn: 'Leave' as const,
	includeHolidaysInTotalWorkingDays: false,
	considerMarkedAttendanceOnHolidays: true,
	considerUnmarkedAttendanceAs: 'Present' as const,
	dailyWagesFractionForHalfDay: '0.5',
	rounding: 'bankers-legacy' as const,
	reason: 'Reviewed against the pinned Frappe bench',
	recordedBy: 9,
};

const validBody = {
	effectiveFrom: '2027-01-01',
	effectiveTo: null,
	payrollBasedOn: 'Leave',
	includeHolidaysInTotalWorkingDays: false,
	considerMarkedAttendanceOnHolidays: true,
	considerUnmarkedAttendanceAs: 'Present',
	dailyWagesFractionForHalfDay: '0.500000',
	rounding: 'bankers-legacy',
	reason: '  Reviewed against the pinned Frappe bench  ',
};

const request = (method?: string, body?: unknown) =>
	new Request('http://localhost/api/payroll/calculation-settings', {
		method,
		headers: { 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});

describe('payroll calculation settings route (#501)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockWithDb.mockImplementation(async (fn: (db: unknown) => unknown) =>
			fn(connection)
		);
		mocks.mockEnsurePermission.mockImplementation(async () => ({
			authorized: true,
			user: { id: 9 },
		}));
		mocks.mockGetPermissionsFor.mockReturnValue(['read', 'update']);
		mocks.mockListPayrollCalculationSettings.mockResolvedValue([RECORDED]);
		mocks.mockRecordPayrollCalculationSettings.mockResolvedValue(RECORDED);
	});

	it('lists settings for payroll:read and reports update availability', async () => {
		const response = await GET(request());

		expect(response.status).toBe(200);
		expect(mocks.mockEnsurePermission).toHaveBeenCalledWith(
			expect.any(Request),
			'payroll',
			'read'
		);
		expect(mocks.mockListPayrollCalculationSettings).toHaveBeenCalledWith(
			connection
		);
		await expect(response.json()).resolves.toEqual({
			success: true,
			data: { settings: [RECORDED], canUpdate: true },
		});
	});

	it('denies a reader without payroll:read and never opens the database', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
		);

		const response = await GET(request());

		expect(response.status).toBe(403);
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
	});

	it('maps an invalid stored row refusal from the list command', async () => {
		mocks.mockListPayrollCalculationSettings.mockRejectedValue(
			new PayrollCalculationSettingsError(
				500,
				'payroll_calculation_settings_invalid',
				'Stored payroll calculation settings #3 are invalid (rounding).'
			)
		);

		const response = await GET(request());

		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toEqual({
			success: false,
			error: 'Stored payroll calculation settings #3 are invalid (rounding).',
			code: 'payroll_calculation_settings_invalid',
		});
	});

	it('records settings for payroll:update with the session actor and normalized input', async () => {
		const response = await POST(request('POST', validBody));

		expect(response.status).toBe(200);
		expect(mocks.mockEnsurePermission).toHaveBeenCalledWith(
			expect.any(Request),
			'payroll',
			'update'
		);
		expect(mocks.mockRecordPayrollCalculationSettings).toHaveBeenCalledWith(
			connection,
			{
				...validBody,
				dailyWagesFractionForHalfDay: '0.5',
				reason: 'Reviewed against the pinned Frappe bench',
			},
			9
		);
		await expect(response.json()).resolves.toEqual({
			success: true,
			data: RECORDED,
		});
	});

	it('denies a writer without payroll:update', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
		);

		const response = await POST(request('POST', validBody));

		expect(response.status).toBe(403);
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
		expect(mocks.mockRecordPayrollCalculationSettings).not.toHaveBeenCalled();
	});

	it('refuses a write when the session has no performer identity', async () => {
		mocks.mockEnsurePermission.mockResolvedValue({
			authorized: true,
			user: null,
		});

		const response = await POST(request('POST', validBody));

		expect(response.status).toBe(401);
		expect(mocks.mockRecordPayrollCalculationSettings).not.toHaveBeenCalled();
	});

	it('rejects a missing reason and stray client fields before the database', async () => {
		const { reason: _reason, ...withoutReason } = validBody;
		expect((await POST(request('POST', withoutReason))).status).toBe(400);
		expect(
			(await POST(request('POST', { ...validBody, performedBy: 999 }))).status
		).toBe(400);
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
	});

	it('maps a domain refusal to its own status, code, and message', async () => {
		mocks.mockRecordPayrollCalculationSettings.mockRejectedValue(
			new PayrollCalculationSettingsError(
				409,
				'payroll_calculation_settings_overlap',
				'These dates overlap recorded payroll calculation settings (#3). Choose an unused period.'
			)
		);

		const response = await POST(request('POST', validBody));

		expect(response.status).toBe(409);
		await expect(response.json()).resolves.toEqual({
			success: false,
			error:
				'These dates overlap recorded payroll calculation settings (#3). Choose an unused period.',
			code: 'payroll_calculation_settings_overlap',
		});
	});

	it('returns a generic 500 for unexpected failures', async () => {
		mocks.mockListPayrollCalculationSettings.mockRejectedValue(
			new Error('connection exploded')
		);

		const response = await GET(request());

		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toEqual({
			success: false,
			error: 'Payroll calculation settings are unavailable. Try again.',
		});
	});
});
