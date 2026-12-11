import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const mocks = vi.hoisted(() => ({
	mockEnsurePermission: vi.fn(),
	mockWithDb: vi.fn(),
	mockLoadStatutoryExportReport: vi.fn(),
	mockBuildStatutoryExportFile: vi.fn(),
	mockBuildReviewedTaxReturnExportFile: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	withDb: mocks.mockWithDb,
}));
vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: mocks.mockEnsurePermission,
	RESOURCES: { PAYROLL: 'payroll' },
	PERMISSIONS: { READ: 'read' },
}));
// Keep the real query parser and error class; fake only the IO functions.
vi.mock('@/server/payroll/statutory-export', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('@/server/payroll/statutory-export')>();
	return {
		...actual,
		loadStatutoryExportReport: mocks.mockLoadStatutoryExportReport,
		buildStatutoryExportFile: mocks.mockBuildStatutoryExportFile,
		buildReviewedTaxReturnExportFile:
			mocks.mockBuildReviewedTaxReturnExportFile,
	};
});

const connection = { execute: vi.fn() };

const { GET, POST } = await import('@/app/api/payroll/statutory-export/route');
const REPORT = {
	month: '2026-06',
	company: 'Accent Techno Solutions Pvt Ltd',
	period: { startDate: '2026-06-01', endDate: '2026-06-30' },
	run: { status: 'finalized' },
	scope: { inScopeSlipCount: 1, excludedSlips: [] },
	formats: [
		{
			format: 'ecr',
			kind: 'filing-file',
			officialFiling: false,
			status: 'ready',
			filename: 'ECR_Accent.txt',
			rowCount: 1,
			blockers: [],
			limits: [],
		},
	],
	limits: [],
};

const request = (qs: string) =>
	new Request(`http://localhost/api/payroll/statutory-export?${qs}`);

describe('payroll statutory export route (#501)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockWithDb.mockImplementation(async (fn: (db: unknown) => unknown) =>
			fn(connection)
		);
		mocks.mockEnsurePermission.mockImplementation(async () => ({
			authorized: true,
			user: { id: 9 },
		}));
		mocks.mockLoadStatutoryExportReport.mockResolvedValue(REPORT);
		mocks.mockBuildStatutoryExportFile.mockResolvedValue({
			kind: 'ready',
			format: 'ecr',
			filename: 'ECR_Accent.txt',
			contentType: 'text/plain; charset=utf-8',
			body: '100000000001#~#ASHA RAO',
			rowCount: 1,
		});
		mocks.mockBuildReviewedTaxReturnExportFile.mockResolvedValue({
			kind: 'ready',
			format: 'tds-review-json',
			filename: 'tds-form138-review-draft-2026-27-Q1-sheet.json',
			contentType: 'application/json; charset=utf-8',
			body: '{"name":"form138_workbook"}',
			rowCount: 1,
		});
	});

	it('returns the operator-review report for payroll:read without a format', async () => {
		const response = await GET(
			request('month=2026-06&company=Accent%20Techno%20Solutions%20Pvt%20Ltd')
		);

		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(mocks.mockEnsurePermission).toHaveBeenCalledWith(
			expect.any(Request),
			'payroll',
			'read'
		);
		expect(mocks.mockLoadStatutoryExportReport).toHaveBeenCalledWith(
			connection,
			{
				month: '2026-06',
				company: 'Accent Techno Solutions Pvt Ltd',
				format: null,
				quarter: 'Q1',
			}
		);
		await expect(response.json()).resolves.toEqual({
			success: true,
			data: REPORT,
		});
	});

	it('downloads a ready file with attachment disposition and no-store', async () => {
		const response = await GET(
			request('month=2026-06&company=Acme&format=ecr')
		);

		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.get('content-type')).toBe(
			'text/plain; charset=utf-8'
		);
		expect(response.headers.get('content-disposition')).toBe(
			'attachment; filename="ECR_Accent.txt"'
		);
		await expect(response.text()).resolves.toBe('100000000001#~#ASHA RAO');
		expect(mocks.mockBuildStatutoryExportFile).toHaveBeenCalledWith(
			connection,
			{ month: '2026-06', company: 'Acme', format: 'ecr', quarter: 'Q1' }
		);
	});

	it('strips quotes and CRLF from builder filenames in the disposition header', async () => {
		mocks.mockBuildStatutoryExportFile.mockResolvedValue({
			kind: 'ready',
			format: 'ecr',
			filename: 'ECR_"evil"\\X\r\nInjected: 1.txt',
			contentType: 'text/plain; charset=utf-8',
			body: 'line',
			rowCount: 1,
		});

		const response = await GET(
			request('month=2026-06&company=Acme&format=ecr')
		);

		expect(response.status).toBe(200);
		const disposition = response.headers.get('content-disposition') ?? '';
		expect(disposition).toBe('attachment; filename="ECR_evilXInjected: 1.txt"');
		expect(disposition).not.toContain('\r');
		expect(disposition).not.toContain('\n');
		expect(disposition).toMatch(/^attachment; filename="[^"]*"$/);
	});

	it('returns 409 with named blockers when the format is blocked', async () => {
		mocks.mockBuildStatutoryExportFile.mockResolvedValue({
			kind: 'blocked',
			format: 'ecr',
			blockers: [
				{
					code: 'uan_missing',
					message: 'Employee EMP001 (slip 501) has no recorded UAN.',
					employeeId: 'EMP001',
					slipId: 501,
					field: 'uan',
				},
			],
			report: REPORT,
		});

		const response = await GET(
			request('month=2026-06&company=Acme&format=ecr')
		);

		expect(response.status).toBe(409);
		expect(response.headers.get('cache-control')).toBe('no-store');
		await expect(response.json()).resolves.toEqual({
			success: false,
			error:
				'Statutory export is blocked by missing or mismatched saved evidence.',
			code: 'statutory_export_blocked',
			blockers: [
				expect.objectContaining({ code: 'uan_missing', employeeId: 'EMP001' }),
			],
		});
	});

	it('denies a reader without payroll:read and never opens the database', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
		);

		const response = await GET(request('month=2026-06&company=Acme'));

		expect(response.status).toBe(403);
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
	});

	it('rejects invalid query params before the database', async () => {
		for (const [qs, code] of [
			['company=Acme', 'invalid_month'],
			['month=2026-06', 'invalid_company'],
			['month=2026-06&company=Acme&format=pdf', 'invalid_format'],
			[
				'month=2026-06&company=Acme&format=tds-review-json&quarter=Q4',
				'quarter_month_mismatch',
			],
			[
				'month=2026-06&company=Acme&companyKey=Other',
				'conflicting_company_params',
			],
		] as const) {
			const response = await GET(request(qs));
			expect(response.status, qs).toBe(400);
			const body = await response.json();
			expect(body.code, qs).toBe(code);
		}
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
	});

	it('returns a generic 500 for unexpected failures', async () => {
		mocks.mockLoadStatutoryExportReport.mockRejectedValue(
			new Error('connection exploded')
		);

		const response = await GET(request('month=2026-06&company=Acme'));

		expect(response.status).toBe(500);
		expect(response.headers.get('cache-control')).toBe('no-store');
		await expect(response.json()).resolves.toEqual({
			success: false,
			error: 'Payroll statutory export is unavailable. Try again.',
		});
	});

	describe('payroll statutory export POST reviewed evidence (#501)', () => {
		const validBody = {
			deductor: { tan: 'MUMW03366G', pan: 'AAACA1234Z' },
			responsiblePerson: { name: 'Tony Stark' },
			challans: [
				{
					challanSerialNo: '12345',
					bsrCode: '1234567',
					challanDate: '2026-06-07',
					tdsAmount: '1000.00',
					surchargeAmount: '0',
					educationCess: '0',
					interest: '0',
					fee: '0',
					others: '0',
					depositAmount: '1000.00',
					taxUtilisedByEarlierReturns: '0',
				},
			],
		};

		const post = (qs: string, body?: unknown) =>
			new Request(`http://localhost/api/payroll/statutory-export?${qs}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: body === undefined ? undefined : JSON.stringify(body),
			});

		it('downloads the reviewed offline review and never stores evidence', async () => {
			const response = await POST(
				post('month=2026-06&company=Acme&format=tds-review-json', validBody)
			);

			expect(response.status).toBe(200);
			expect(response.headers.get('cache-control')).toBe('no-store');
			expect(response.headers.get('content-disposition')).toBe(
				'attachment; filename="tds-form138-review-draft-2026-27-Q1-sheet.json"'
			);
			await expect(response.text()).resolves.toBe(
				'{"name":"form138_workbook"}'
			);
			expect(mocks.mockBuildReviewedTaxReturnExportFile).toHaveBeenCalledWith(
				connection,
				{
					month: '2026-06',
					company: 'Acme',
					format: 'tds-review-json',
					quarter: 'Q1',
				},
				validBody
			);
		});

		it('rejects evidence that tries to supply deductions before the database', async () => {
			const response = await POST(
				post('month=2026-06&company=Acme&format=tds-review-json', {
					...validBody,
					deductees: [],
				})
			);

			expect(response.status).toBe(400);
			const body = await response.json();
			expect(body.code).toBe('invalid_evidence');
			expect(typeof body.error).toBe('string');
			expect(mocks.mockWithDb).not.toHaveBeenCalled();
		});

		it('rejects non-TDS formats and malformed JSON before the database', async () => {
			const ecrResponse = await POST(
				post('month=2026-06&company=Acme&format=ecr', validBody)
			);
			expect(ecrResponse.status).toBe(400);
			expect((await ecrResponse.json()).code).toBe('invalid_format');

			const rawPost = new Request(
				'http://localhost/api/payroll/statutory-export?month=2026-06&company=Acme&format=tds-review-xlsx',
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: 'not-json',
				}
			);
			const malformed = await POST(rawPost);
			expect(malformed.status).toBe(400);
			expect((await malformed.json()).code).toBe('invalid_evidence');
			expect(mocks.mockWithDb).not.toHaveBeenCalled();
		});

		it('surfaces builder blockers as the shared 409 shape', async () => {
			mocks.mockBuildReviewedTaxReturnExportFile.mockResolvedValue({
				kind: 'blocked',
				format: 'tds-review-xlsx',
				blockers: [
					{
						code: 'tan_invalid',
						message:
							"TAN 'BAD' is not a valid TAN (expected format AAAA99999A).",
						field: 'deductor.tan',
					},
				],
				report: REPORT,
			});

			const response = await POST(
				post('month=2026-06&company=Acme&format=tds-review-xlsx', validBody)
			);

			expect(response.status).toBe(409);
			const body = await response.json();
			expect(body.code).toBe('statutory_export_blocked');
			expect(body.blockers[0].code).toBe('tan_invalid');
		});
	});
});
