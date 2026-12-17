import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { grantFor } from '../test-perms';

const mocks = vi.hoisted(() => ({
	ensurePermission: vi.fn(),
	withTransaction: vi.fn(async (fn: (db: unknown) => unknown) =>
		fn({ query: vi.fn(async () => [[], undefined]) })
	),
	query: vi.fn(),
	resolvePayrollIncomeTaxEvidence: vi.fn(),
	readPayrollTaxOpening: vi.fn(),
	savePayrollTaxOpening: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	withTransaction: mocks.withTransaction,
	query: mocks.query,
}));
vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: mocks.ensurePermission,
	RESOURCES: { PAYROLL: 'payroll' },
	PERMISSIONS: { READ: 'read', UPDATE: 'update' },
}));
vi.mock('@/server/payroll-drafts', () => ({
	loadPayrollDraftCalculation: vi.fn(async () => ({
		status: 'ready',
		blockers: [],
	})),
	taxPeriodStartOf: (month: string) => {
		const year = Number(month.slice(0, 4));
		const monthNumber = Number(month.slice(5, 7));
		return `${monthNumber >= 4 ? year : year - 1}-04-01`;
	},
	PINNED_INDIA_TAX_SLABS: {
		'New Tax Regime: 2025-2026': {
			name: 'New Tax Regime: 2025-2026',
			effectiveFrom: '2025-04-01',
		},
	},
	resolvePayrollIncomeTaxEvidence: mocks.resolvePayrollIncomeTaxEvidence,
	readPayrollTaxOpening: mocks.readPayrollTaxOpening,
	savePayrollTaxOpening: mocks.savePayrollTaxOpening,
}));

// Dynamic import is required here: route modules must load after the
// hoisted vi.mock factories register, so a static import would bind the
// real permission gate and database instead of the test doubles.
const { GET, POST } =
	await import('@/app/api/payroll/income-tax-evidence/route');

const grant = grantFor(mocks.ensurePermission);

function grantUpdateAs(userId = 7) {
	mocks.ensurePermission.mockImplementation(
		async (_request: Request, resource: string, permission: string) =>
			`${resource}:${permission}` === 'payroll:update'
				? { authorized: true, response: null, user: { id: userId } }
				: NextResponse.json(
						{ success: false, error: 'Forbidden: missing permission' },
						{ status: 403 }
					)
	);
}

function resolvedEvidence(overrides: Record<string, unknown> = {}) {
	return {
		evidence: {
			openingTaxableEarnings: { state: 'explicit', amount: 960000 },
			openingTaxDeducted: { state: 'explicit', amount: 62000 },
			otherIncomes: { state: 'explicit', amount: 0 },
			taxSlabName: null,
		},
		opening: {
			tax_slab_name: null,
			opening_taxable_earnings: 960000,
			opening_tax_deducted: 62000,
			other_incomes: 0,
			tds_exempt: false,
			opening_through_month: '2026-09-01',
			note: null,
			recorded_by: 7,
		},
		priorSlips: [],
		taxPeriodStart: '2026-04-01',
		missingHistoryMonths: [],
		unavailable: false,
		...overrides,
	};
}

function postRequest(body: unknown) {
	return new Request('http://localhost/api/payroll/income-tax-evidence', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
}

describe('payroll income-tax-evidence route', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.withTransaction.mockImplementation(
			async (fn: (db: unknown) => unknown) =>
				fn({ query: vi.fn(async () => [[], undefined]) })
		);
		mocks.query.mockResolvedValue([
			[{ joining_date: '2026-04-01' }],
			undefined,
		]);
		mocks.resolvePayrollIncomeTaxEvidence.mockResolvedValue(resolvedEvidence());
		mocks.readPayrollTaxOpening.mockResolvedValue(null);
		mocks.savePayrollTaxOpening.mockResolvedValue(undefined);
	});

	it('denies GET without payroll:read', async () => {
		grant('employees:read');
		const res = await GET(
			new Request(
				'http://localhost/api/payroll/income-tax-evidence?employee_id=9&month=2026-10'
			)
		);
		expect(res.status).toBe(403);
		expect(mocks.resolvePayrollIncomeTaxEvidence).not.toHaveBeenCalled();
	});

	it('returns the resolved period evidence for payroll:read', async () => {
		grant('payroll:read');
		const res = await GET(
			new Request(
				'http://localhost/api/payroll/income-tax-evidence?employee_id=9&month=2026-10-01'
			)
		);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.success).toBe(true);
		expect(body.data).toMatchObject({
			employee_id: 9,
			tax_period_start: '2026-04-01',
			evidence_engaged: true,
			opening_taxable_earnings: { state: 'explicit', amount: 960000 },
			slabs: [{ name: 'New Tax Regime: 2025-2026' }],
		});
		expect(mocks.resolvePayrollIncomeTaxEvidence).toHaveBeenCalledWith(
			null,
			9,
			'2026-10',
			'2026-04-01'
		);
	});

	it('returns 404 for an unknown employee', async () => {
		grant('payroll:read');
		mocks.query.mockResolvedValue([[], undefined]);
		const res = await GET(
			new Request(
				'http://localhost/api/payroll/income-tax-evidence?employee_id=99&month=2026-10'
			)
		);
		expect(res.status).toBe(404);
	});

	it('saves explicit zero openings as the actor and returns the resolution', async () => {
		grantUpdateAs(7);
		const res = await POST(
			postRequest({
				employee_id: 9,
				month: '2026-10',
				opening_taxable_earnings: 0,
				opening_tax_deducted: 0,
				other_incomes: 0,
				opening_through_month: '2026-09',
			})
		);
		expect(res.status).toBe(200);
		expect(mocks.savePayrollTaxOpening).toHaveBeenCalledWith(
			expect.anything(),
			{
				employee_id: 9,
				tax_period_start: '2026-04-01',
				tax_slab_name: null,
				opening_taxable_earnings: 0,
				opening_tax_deducted: 0,
				other_incomes: 0,
				tds_exempt: false,
				opening_through_month: '2026-09-01',
				note: null,
			},
			7
		);
	});

	it('preserves omitted fields from the stored opening row', async () => {
		grantUpdateAs(7);
		mocks.readPayrollTaxOpening.mockResolvedValue({
			tax_slab_name: 'New Tax Regime: 2025-2026',
			opening_taxable_earnings: 960000,
			opening_tax_deducted: 62000,
			other_incomes: 0,
			opening_through_month: '2026-09-01',
			note: 'prior employer',
			recorded_by: 3,
		});
		const res = await POST(
			postRequest({
				employee_id: 9,
				month: '2026-10',
				opening_tax_deducted: 63000,
			})
		);
		expect(res.status).toBe(200);
		expect(mocks.savePayrollTaxOpening).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				opening_taxable_earnings: 960000,
				opening_tax_deducted: 63000,
				tax_slab_name: 'New Tax Regime: 2025-2026',
				note: 'prior employer',
			}),
			7
		);
	});

	it('parses string amounts through Decimal half-up, never float (#512)', async () => {
		grantUpdateAs(7);
		const res = await POST(
			postRequest({
				employee_id: 9,
				month: '2026-10',
				opening_taxable_earnings: '2.675',
			})
		);
		expect(res.status).toBe(200);
		// Number('2.675') float-rounds to 2.67; Decimal half-up is 2.68.
		expect(mocks.savePayrollTaxOpening).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ opening_taxable_earnings: 2.68 }),
			7
		);
	});

	it('excludes soft-deleted employees from the employment lookup', async () => {
		grant('payroll:read');
		mocks.query.mockResolvedValue([[], undefined]);
		const res = await GET(
			new Request(
				'http://localhost/api/payroll/income-tax-evidence?employee_id=9&month=2026-10'
			)
		);
		expect(res.status).toBe(404);
		expect(mocks.query).toHaveBeenCalledWith(
			expect.stringContaining('isDelete = 0'),
			[9]
		);
		expect(mocks.resolvePayrollIncomeTaxEvidence).not.toHaveBeenCalled();
	});

	it('rejects negative amounts and unknown slabs', async () => {
		grantUpdateAs(7);
		const negative = await POST(
			postRequest({
				employee_id: 9,
				month: '2026-10',
				opening_taxable_earnings: -5,
			})
		);
		expect(negative.status).toBe(400);

		const slab = await POST(
			postRequest({
				employee_id: 9,
				month: '2026-10',
				tax_slab_name: 'Bogus Regime',
			})
		);
		expect(slab.status).toBe(400);
		const slabBody = await slab.json();
		expect(slabBody.code).toBe('income_tax_slab_unsupported');
		expect(mocks.savePayrollTaxOpening).not.toHaveBeenCalled();
	});
});
