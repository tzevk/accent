import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SlipPdfModule from '@/lib/slip-pdf';
import { grantFor } from './test-perms';

const mocks = vi.hoisted(() => ({
	mockDbConnect: vi.fn(),
	mockEnsurePermission: vi.fn(),
	mockExecute: vi.fn(),
}));

vi.mock('@/utils/database', () => ({ dbConnect: mocks.mockDbConnect }));
vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: mocks.mockEnsurePermission,
	RESOURCES: { PAYROLL: 'payroll' },
	PERMISSIONS: { READ: 'read', UPDATE: 'update', DELETE: 'delete' },
}));

// jsPDF output is compressed bytes, so nothing can read the amounts back out of
// a rendered PDF. Capture what the renderer is handed instead: those slips are
// exactly what the document prints. `normalizeSlips` stays real — it is half of
// what this test is about.
vi.mock('@/lib/slip-pdf', async (importOriginal) => ({
	...(await importOriginal<typeof SlipPdfModule>()),
	renderSlipsPdf: vi.fn(() => Buffer.from('pdf')),
}));

const { GET: getSlips } = await import('@/app/api/payroll/slips/route');
const { GET: getBulkPdf } = await import('@/app/api/payroll/bulk-pdf/route');
const { renderSlipsPdf, slipSalaryContextNotice } =
	await import('@/lib/slip-pdf');
const {
	slipFigures,
	normalizedSlipFigures,
	isFrappePayrollSlip,
	ptAdjustmentFor,
	slipPayBasis,
} = await import('@/lib/payroll');

const grant = grantFor(mocks.mockEnsurePermission);

const MONTH = '2026-08-01';

/**
 * A Payroll Slip is a snapshot, so its own columns are the money. Row 1 is the
 * case that used to drift: the slip stored Basic 27000 while its recorded
 * Salary Profile now says 18000, and the slip's own totals were computed from
 * the stored 27000 — reading a profile back in is how the printed slip stopped
 * adding up.
 *
 * Rows 2 and 3 have no Basic of their own, so their recorded/confirmed salary
 * context repairs it (a canonical Basic, then Basic+DA — see
 * `@/lib/payroll-slip-salary`). Row 3 also has no `total_earnings`, so its Gross
 * falls back to the stored `gross`.
 */
const SLIP_ROWS = [
	{
		id: 1,
		month: MONTH,
		employee_id: 7,
		employee_name: 'Asha Rao',
		basic: '27000.00',
		da_used: '0.00',
		da: '0.00',
		salary_context: { figure_basic: 18000 },
		hra: '9000.00',
		total_earnings: '54000.00',
		total_deductions: '2000.00',
		net_pay: '52000.00',
	},
	{
		id: 2,
		month: MONTH,
		employee_id: 9,
		employee_name: 'Bilal Khan',
		basic: '0.00',
		da_used: '0.00',
		da: '0.00',
		salary_context: { figure_basic: 45000 },
		total_earnings: null,
		gross: '47500.00',
		total_deductions: '2000.00',
		net_pay: '45500.00',
	},
	{
		id: 3,
		month: MONTH,
		employee_id: 11,
		employee_name: 'Chitra Menon',
		basic: null,
		da_used: null,
		da: '1500.00',
		salary_context: { figure_basic: 52000 },
		total_earnings: '39000.00',
		total_deductions: null,
		net_pay: null,
	},
	{
		// DA in the snapshot AND a month rate that replaces it: the row a second
		// derivation would move a second time, because `da_used` still holds 1000
		// after the split was made against 2500.
		id: 4,
		month: MONTH,
		employee_id: 14,
		employee_name: 'Dev Patel',
		basic: '20000.00',
		da_used: '1000.00',
		da: '1000.00',
		salary_context: { figure_basic: 26000 },
		total_earnings: '26000.00',
		total_deductions: '1500.00',
		net_pay: '24500.00',
	},
];

/**
 * The recorded/confirmed agreements behind those slips. The shared reader
 * resolves one context per slip from these rows; `slipFigures` then consumes
 * only that context's Basic fallback, never a joined current profile.
 */
const PROFILES = [
	{
		id: 101,
		employee_id: 7,
		effective_from: MONTH,
		effective_to: null,
		is_active: 1,
		cancelled_at: null,
		salary_type: 'monthly',
		basic: '18000.00',
		basic_plus_da: '18000.00',
	},
	{
		id: 102,
		employee_id: 9,
		effective_from: MONTH,
		effective_to: null,
		is_active: 1,
		cancelled_at: null,
		salary_type: 'monthly',
		basic: '45000.00',
		basic_plus_da: '48000.00',
	},
	{
		id: 103,
		employee_id: 11,
		effective_from: MONTH,
		effective_to: null,
		is_active: 1,
		cancelled_at: null,
		salary_type: 'monthly',
		basic: null,
		basic_plus_da: '52000.00',
	},
	{
		id: 104,
		employee_id: 14,
		effective_from: MONTH,
		effective_to: null,
		is_active: 1,
		cancelled_at: null,
		salary_type: 'monthly',
		basic: '26000.00',
		basic_plus_da: '28000.00',
	},
];

/**
 * The month's DA Component Rate is percentage-valued, which contributes nothing
 * to the fixed amount readers expect — so every slip keeps its stored DA.
 */
const PERCENTAGE_DA = [
	{
		value_type: 'percentage',
		value: 12,
		effective_from: '2026-04-01',
		effective_to: null,
	},
];

const FIXED_DA = [
	{
		value_type: 'fixed',
		value: 2500,
		effective_from: '2026-04-01',
		effective_to: null,
	},
];

/**
 * Every route reads the slips, then resolves their recorded/confirmed contexts
 * and the month's DA rate; anything else (a run or audit lookup) gets empty
 * rows. Both suites stub through here, so a test that changes only the DA rate
 * cannot drop the context read the Basic fallback comes from.
 */
const stubQueries = (daRows: unknown[]) => {
	mocks.mockExecute.mockImplementation(async (sql: unknown) => {
		const text =
			typeof sql === 'string'
				? sql
				: String((sql as { sql?: unknown })?.sql ?? '');
		if (text.includes('FROM payroll_schedules')) return [daRows, undefined];
		if (text.includes('FROM employee_salary_profile'))
			return [PROFILES, undefined];
		if (text.includes('FROM payroll_slips')) return [SLIP_ROWS, undefined];
		return [[], undefined];
	});
};

/** The six figures the shared derivation reads off a raw slip row. */
const rawFigures = (row: Record<string, unknown>) => {
	const figures = slipFigures(row);
	return {
		basic: figures.basic,
		da: figures.da,
		basicPlusDa: figures.basicPlusDa,
		gross: figures.gross,
		deductions: figures.deductions,
		net: figures.net,
	};
};

/**
 * The six figures a renderer reads off a row the shared normalization has
 * already written `basic`/`da`/`basic_plus_da_source` onto — the shape the
 * listing returns and the PDF renderer is handed. Only the other three come
 * straight from the derivation, as they do in the document and the PDF.
 */
const normalizedFigures = (row: Record<string, unknown>) => {
	const { gross, deductions, net } = slipFigures(row);
	return {
		basic: row.basic,
		da: row.da,
		basicPlusDa: row.basic_plus_da_source,
		gross,
		deductions,
		net,
	};
};

/** The month rate is percentage-valued, so no slip's stored DA moves. */
const EXPECTED = [
	{
		basic: 27000,
		da: 0,
		basicPlusDa: 27000,
		gross: 54000,
		deductions: 2000,
		net: 52000,
	},
	{
		basic: 45000,
		da: 0,
		basicPlusDa: 45000,
		gross: 47500,
		deductions: 2000,
		net: 45500,
	},
	{
		// No Basic of its own: the Salary Profile's Basic+DA repairs it and the
		// legacy Salary Structure (40000) is not reached.
		basic: 50500,
		da: 1500,
		basicPlusDa: 52000,
		gross: 39000,
		deductions: 0,
		net: 0,
	},
	{
		basic: 20000,
		da: 1000,
		basicPlusDa: 21000,
		gross: 26000,
		deductions: 1500,
		net: 24500,
	},
];

/** A fixed rate for the month replaces every slip's stored DA. */
const EXPECTED_FIXED_DA = [
	{
		basic: 24500,
		da: 2500,
		basicPlusDa: 27000,
		gross: 54000,
		deductions: 2000,
		net: 52000,
	},
	{
		basic: 42500,
		da: 2500,
		basicPlusDa: 45000,
		gross: 47500,
		deductions: 2000,
		net: 45500,
	},
	{
		basic: 49500,
		da: 2500,
		basicPlusDa: 52000,
		gross: 39000,
		deductions: 0,
		net: 0,
	},
	{
		basic: 18500,
		da: 2500,
		basicPlusDa: 21000,
		gross: 26000,
		deductions: 1500,
		net: 24500,
	},
];

const statements = () =>
	mocks.mockExecute.mock.calls.map(([sql]) => String(sql));

/** The slips handed to the PDF renderer by the most recent render call. */
const renderedSlips = () =>
	vi.mocked(renderSlipsPdf).mock.calls.at(-1)?.[0] ?? [];

const listedSlips = async () => {
	grant('payroll:read');
	const res = await getSlips(
		new Request(`http://localhost/api/payroll/slips?month=${MONTH}`)
	);
	expect(res.status).toBe(200);
	return (await res.json()).data as Array<Record<string, unknown>>;
};

const pdfSlips = async () => {
	grant('payroll:read');
	const res = await getBulkPdf(
		new Request(`http://localhost/api/payroll/bulk-pdf?month=${MONTH}`)
	);
	expect(res.status).toBe(200);
	return renderedSlips() as Array<Record<string, unknown>>;
};

describe('Payroll Slip figures are derived once (issue #251)', () => {
	beforeEach(() => {
		// clearAllMocks, not resetAllMocks: the renderer's stub implementation has
		// to survive between tests.
		vi.clearAllMocks();
		mocks.mockDbConnect.mockResolvedValue({
			execute: mocks.mockExecute,
			query: mocks.mockExecute,
			release: vi.fn(),
		});
		stubQueries(PERCENTAGE_DA);
	});

	it('hands the listing and the PDF export the same six figures per slip', async () => {
		const listed = await listedSlips();

		// The route's own columns first: the snapshot's Basic wins over the Salary
		// Profile, a stored zero falls through to the profile, and a percentage
		// rate leaves the slip's own DA in place.
		expect(listed.map((row) => row.basic)).toEqual([
			27000, 45000, 50500, 20000,
		]);
		expect(listed.map((row) => row.da)).toEqual([0, 0, 1500, 1000]);
		expect(listed.map((row) => row.basic_plus_da_source)).toEqual([
			27000, 45000, 52000, 21000,
		]);
		expect(listed.map(normalizedFigures)).toEqual(EXPECTED);

		const rendered = await pdfSlips();

		expect(rendered).toHaveLength(4);
		expect(rendered.map(normalizedFigures)).toEqual(EXPECTED);
		// The PDF is handed each slip's recorded/confirmed context, never a joined
		// current profile; that context is the only profile-derived Basic input.
		expect(rendered.map((slip) => slip.salary_context?.figure_basic)).toEqual([
			18000, 45000, 52000, 26000,
		]);
		// Same figures figure for figure — the tripwire is the literals above, this
		// is the promise that the two renderers cannot drift apart again.
		expect(rendered.map(normalizedFigures)).toEqual(
			listed.map(normalizedFigures)
		);
		// And the raw rows those two readers started from derive to the same six:
		// one chain, so there is nothing to reconcile between them.
		expect(SLIP_ROWS.map(rawFigures)).toEqual(EXPECTED);

		// Each route consulted the month's schedule, and it is the percentage row
		// the stored-DA expectations depend on.
		expect(
			statements().filter((sql) => sql.includes('FROM payroll_schedules'))
		).toHaveLength(2);
		expect(
			mocks.mockExecute.mock.calls
				.filter(([sql]) => String(sql).includes('FROM payroll_schedules'))
				.map(([, params]) => (params as unknown[])[0])
		).toEqual([MONTH, MONTH]);
	});

	it("lets the month's fixed DA rate re-split the snapshot, Basic+DA intact", async () => {
		stubQueries(FIXED_DA);

		const listed = await listedSlips();

		expect(listed.map(normalizedFigures)).toEqual(EXPECTED_FIXED_DA);
		// A reader of that same row — the run dashboard — reads these figures back
		// instead of deriving them again. Deriving again would take row 4's derived
		// Basic (18500) and the raw `da_used` still behind it (1000) and move the
		// split a second time, printing a Basic no other reader shows.
		expect(listed.map(normalizedSlipFigures)).toEqual(EXPECTED_FIXED_DA);
		// Basic+DA is the snapshot's own number either way: the scheduled rate only
		// moves the split, never the amount.
		expect(listed.map((row) => row.basic_plus_da_source)).toEqual(
			SLIP_ROWS.map((row) => rawFigures(row).basicPlusDa)
		);
	});

	it('keeps the three totals on the snapshot, whatever the profile says now', async () => {
		const listed = await listedSlips();

		// A reader that recomputed Gross from the row's allowance columns would
		// report 45000 here, and a Net of 43000 — money the employee never got.
		expect(listed[0]).toMatchObject({
			total_earnings: '54000.00',
			total_deductions: '2000.00',
			net_pay: '52000.00',
		});
		expect(normalizedFigures(listed[0]).gross).toBe(54000);
		expect(normalizedFigures(listed[0]).net).toBe(52000);
	});

	it('prints a disclosure when the salary history cannot name one agreement', () => {
		expect(slipSalaryContextNotice({ state: 'recorded' })).toBe('');
		expect(slipSalaryContextNotice({ state: 'confirmed' })).toBe('');
		expect(slipSalaryContextNotice({ state: 'unavailable' })).toContain(
			'COULD NOT BE CONFIRMED'
		);
		expect(slipSalaryContextNotice({ state: 'ambiguous' })).toContain(
			'MORE THAN ONE SALARY AGREEMENT'
		);
	});
});

describe('Frappe-priced Payroll Slips (#501) keep their calculated figures', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.mockDbConnect.mockResolvedValue({
			execute: mocks.mockExecute,
			query: mocks.mockExecute,
			release: vi.fn(),
		});
		stubQueries(FIXED_DA);
	});

	const frappeRow = {
		id: 501,
		month: MONTH,
		employee_id: 21,
		basic: '30000.00',
		da_used: '4500.00',
		da: '4500.00',
		salary_profile_id: 701,
		salary_profile_source: 'payroll_agreements',
		salary_context: {
			figure_basic: 99999,
			salary_profile_source: 'payroll_agreements',
		},
		total_earnings: '75000.00',
		total_deductions: '5000.00',
		net_pay: '70000.00',
		pt: '200.00',
		profile_basic: 88888,
	};

	it('identifies Frappe slips by recorded source, on the row or its context', () => {
		expect(isFrappePayrollSlip(frappeRow)).toBe(true);
		expect(
			isFrappePayrollSlip({
				salary_context: { agreement_source: 'payroll_agreements' },
			})
		).toBe(true);
		expect(isFrappePayrollSlip(SLIP_ROWS[0])).toBe(false);
		expect(isFrappePayrollSlip(null)).toBe(false);
	});

	it('never resplits Frappe Basic/DA by the legacy DA rate, whatever profiles say', () => {
		// A fixed scheduled DA of 2500 re-splits every legacy slip above; the
		// Frappe slip's calculated DA of 4500 stands, and its Basic never
		// absorbs the difference.
		expect(rawFigures(frappeRow)).toEqual({
			basic: 30000,
			da: 4500,
			basicPlusDa: 34500,
			gross: 75000,
			deductions: 5000,
			net: 70000,
		});
		expect(slipFigures(frappeRow, { scheduledDA: 2500 }).da).toBe(4500);

		// A stored zero Basic on a Frappe slip (an hourly slip priced from
		// submitted Payable Hours lands its wage in other earnings) is a real
		// zero: no context figure and no profile key repairs it.
		const zeroBasic = {
			...frappeRow,
			basic: '0.00',
			da_used: '0.00',
			da: '0.00',
			total_earnings: '12000.00',
		};
		expect(rawFigures(zeroBasic)).toMatchObject({
			basic: 0,
			da: 0,
			basicPlusDa: 0,
			gross: 12000,
		});
	});

	it('exempts Frappe slips from the February PT correction only', () => {
		const february = '2026-02-01';
		expect(Number(ptAdjustmentFor(frappeRow, february))).toBe(0);
		// Legacy slips keep the flat February correction (300 - stored 200).
		expect(Number(ptAdjustmentFor({ pt: '200.00' }, february))).toBe(100);
		expect(Number(ptAdjustmentFor({ pt: '200.00' }, MONTH))).toBe(0);
	});

	it('never labels a Frappe agreement unconfirmed for missing from the legacy context', () => {
		// The legacy context reader reports a `payroll_agreements` slip as
		// `unavailable` because it resolves no Salary Profile for it. That
		// reviewed agreement is confirmed by its own provenance, so the
		// printed disclosure must stay silent in either source spelling.
		expect(
			slipSalaryContextNotice({
				state: 'unavailable',
				salary_profile_source: 'payroll_agreements',
			})
		).toBe('');
		expect(
			slipSalaryContextNotice({
				state: 'unavailable',
				agreement_source: 'payroll_agreements',
			})
		).toBe('');
		// A legacy slip the context genuinely cannot confirm keeps its notice.
		expect(slipSalaryContextNotice({ state: 'unavailable' })).toContain(
			'COULD NOT BE CONFIRMED'
		);
	});

	it('keeps stored Basic/DA in the listing and the PDF under a fixed legacy DA rate', async () => {
		mocks.mockExecute.mockImplementation(async (sql: unknown) => {
			const text = String(sql);
			if (text.includes('FROM payroll_schedules')) return [FIXED_DA, undefined];
			if (text.includes('FROM employee_salary_profile'))
				return [PROFILES, undefined];
			if (text.includes('FROM payroll_slips')) return [[frappeRow], undefined];
			return [[], undefined];
		});

		const expected = {
			basic: 30000,
			da: 4500,
			basicPlusDa: 34500,
			gross: 75000,
			deductions: 5000,
			net: 70000,
		};

		const listed = await listedSlips();
		expect(listed.map(normalizedFigures)).toEqual([expected]);
		// A normalized-row reader (dashboard, company sheet, PDF document)
		// reads the same split back without deriving it again.
		expect(listed.map(normalizedSlipFigures)).toEqual([expected]);

		const rendered = await pdfSlips();
		expect(rendered.map(normalizedFigures)).toEqual([expected]);
		expect(rendered.map(normalizedSlipFigures)).toEqual([expected]);
		// The context the PDF was handed is the legacy reader's `unavailable`
		// for this source, yet the document prints no unconfirmed disclosure.
		expect(rendered[0]?.salary_context).toMatchObject({
			state: 'unavailable',
			salary_profile_source: 'payroll_agreements',
		});
		expect(slipSalaryContextNotice(rendered[0]?.salary_context)).toBe('');
	});

	it('does not search the legacy DA schedule to normalize an all-Frappe PDF batch', async () => {
		mocks.mockExecute.mockImplementation(async (sql: unknown) => {
			const text = String(sql);
			if (text.includes('FROM payroll_schedules')) return [FIXED_DA, undefined];
			if (text.includes('FROM employee_salary_profile'))
				return [PROFILES, undefined];
			if (text.includes('FROM payroll_slips')) return [[frappeRow], undefined];
			return [[], undefined];
		});

		const rendered = await pdfSlips();
		expect(rendered.map(normalizedSlipFigures)).toEqual([
			{
				basic: 30000,
				da: 4500,
				basicPlusDa: 34500,
				gross: 75000,
				deductions: 5000,
				net: 70000,
			},
		]);
		expect(
			statements().some((sql) => sql.includes('FROM payroll_schedules'))
		).toBe(false);
	});
});

describe('Payroll Slip recorded Pay Basis (#490)', () => {
	it('reads the basis and proration evidence from the slip snapshot', () => {
		expect(
			slipPayBasis({
				pay_basis: 'monthly',
				agreed_monthly_gross: '52000.00',
				month_working_days: '24.00',
				employment_working_days: '12.00',
				unpaid_leave_days: '0.50',
				paid_working_days: '11.50',
			})
		).toEqual({
			basis: 'monthly',
			label: 'Monthly salary',
			amount: 52000,
			monthWorkingDays: 24,
			employmentWorkingDays: 12,
			unpaidLeaveDays: 0.5,
			paidWorkingDays: 11.5,
			payableHours: null,
			timesheetSubmissionId: null,
			timesheetSubmissionVersion: null,
		});
	});

	it('returns null for a legacy slip that recorded no Pay Basis', () => {
		expect(slipPayBasis({ pay_basis: null, gross: '1000.00' })).toBeNull();
	});

	it('shows the agreed wage and submitted Payable Hours for an hourly slip', () => {
		expect(
			slipPayBasis({
				pay_basis: 'hourly',
				agreed_hourly_wage: '275.50',
				payable_hours: '104.3333',
				timesheet_submission_id: 51,
				timesheet_submission_version: 2,
			})
		).toMatchObject({
			basis: 'hourly',
			label: 'Hourly wage',
			amount: 275.5,
			payableHours: 104.3333,
			timesheetSubmissionId: 51,
			timesheetSubmissionVersion: 2,
		});
	});

	it('keeps a zero-wage hourly draft distinct from a legacy slip', () => {
		expect(
			slipPayBasis({
				pay_basis: 'hourly',
				agreed_hourly_wage: '300.00',
				payable_hours: '0.0000',
				timesheet_submission_id: null,
			})
		).toMatchObject({
			basis: 'hourly',
			amount: 300,
			payableHours: 0,
			timesheetSubmissionId: null,
		});
	});
});
