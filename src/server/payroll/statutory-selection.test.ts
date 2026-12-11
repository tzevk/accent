import type { PoolConnection } from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import {
	selectStatutoryCompanySettings,
	selectStatutoryEmployeeEligibility,
	type StatutoryCompanySettingsRecord,
	type StatutoryEmployeeEligibilityRecord,
	type StatutoryOpeningRecord,
	type StatutoryOpenings,
} from '@/lib/statutory-payroll-evidence';
import type {
	PayrollComponent,
	PayrollCalculationInput,
} from './component-calculation';
import { calculatePayrollWithIndiaStatutory } from './statutory-pipeline';
import {
	buildStatutoryPayrollInputs,
	type RecordedSlipEvidence,
	type StatutoryPayrollEvidenceInput,
} from './statutory-inputs';
import {
	payrollStatutorySelectionCommandSchema,
	listPayrollStatutorySelections,
	readPayrollStatutorySelection,
	recordPayrollStatutorySelection,
	resolvePayrollStatutorySelection,
	PayrollStatutorySelectionError,
	type PayrollStatutorySelectionResolverInput,
	type StoredPayrollStatutorySelectionRow,
} from './statutory-selection';
import type { ExplicitCalendarDateEvidence } from './payroll-period-factor';

const COMPANY_KEY = 'Accent Techno Solutions Pvt Ltd';

function storedRow(
	overrides: Partial<StoredPayrollStatutorySelectionRow> = {}
): StoredPayrollStatutorySelectionRow {
	return {
		id: 11,
		companyKey: COMPANY_KEY,
		effectiveFrom: '2026-04-01',
		effectiveTo: null,
		payrollPeriodStartDate: '2026-04-01',
		payrollPeriodEndDate: '2027-03-31',
		taxSlabName: 'New Tax Regime: 2025-2026',
		taxableEarningCodes: ['TAXABLE'],
		tdsComponentCode: 'INCOME_TAX',
		tdsPrecision: 2,
		tdsDependsOnPaymentDays: false,
		componentNames: { TAXABLE: 'Taxable Salary' },
		reviewedBy: 7,
		reviewedAt: '2026-04-02 10:00:00',
		version: 1,
		...overrides,
	};
}

function explicitDate(date: string): ExplicitCalendarDateEvidence {
	return { state: 'explicit', date };
}

const NO_RELIEVING: ExplicitCalendarDateEvidence = { state: 'explicit_none' };

function resolverInput(
	overrides: Partial<PayrollStatutorySelectionResolverInput> = {}
): PayrollStatutorySelectionResolverInput {
	return {
		month: '2026-10',
		companyKey: COMPANY_KEY,
		joiningDate: explicitDate('2020-01-01'),
		relievingDate: NO_RELIEVING,
		payrollPeriod: {
			state: 'explicit',
			startDate: '2026-04-01',
			endDate: '2027-03-31',
		},
		...overrides,
	};
}

function resolve(
	rows: readonly StoredPayrollStatutorySelectionRow[],
	overrides: Partial<PayrollStatutorySelectionResolverInput> = {}
) {
	return resolvePayrollStatutorySelection(
		{ state: 'read', rows },
		resolverInput(overrides)
	);
}

function blockerCodes(result: ReturnType<typeof resolve>): string[] {
	return result.kind === 'blocked'
		? result.blockers.map(({ code }) => code)
		: [];
}

describe('resolvePayrollStatutorySelection', () => {
	it('resolves the covering selection with remaining periods from the period factor', () => {
		const result = resolve([storedRow()]);

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.companyKey).toBe(COMPANY_KEY);
		expect(result.incomeTax.kind).toBe('configured');
		if (result.incomeTax.kind !== 'configured') return;
		expect(result.incomeTax.taxSlab.name).toBe('New Tax Regime: 2025-2026');
		// October of an Apr–Mar period: 6 remaining sub-periods, derived.
		expect(result.incomeTax.remainingSubPeriods).toEqual({
			state: 'explicit',
			amount: '6',
		});
		expect(result.incomeTax.taxableEarningCodes).toEqual(['TAXABLE']);
		expect(result.incomeTax.tdsComponentCode).toBe('INCOME_TAX');
		expect(result.incomeTax.tdsPrecision).toBe(2);
		expect(result.incomeTax.dependsOnPaymentDays).toBe(false);
		expect(result.componentNames).toEqual({ TAXABLE: 'Taxable Salary' });
		expect(result.selection).toMatchObject({
			id: 11,
			version: 1,
			reviewedBy: 7,
			taxSlabName: 'New Tax Regime: 2025-2026',
		});
		expect(result.payrollPeriod).toEqual({
			startDate: '2026-04-01',
			endDate: '2027-03-31',
			frequency: 'Monthly',
		});
	});

	it('blocks missing when no selection covers the month', () => {
		expect(blockerCodes(resolve([]))).toContain('selection_missing');
		expect(
			blockerCodes(resolve([storedRow({ effectiveFrom: '2026-11-01' })]))
		).toContain('selection_missing');
		expect(
			blockerCodes(resolve([storedRow({ effectiveTo: '2026-09-30' })]))
		).toContain('selection_missing');
	});

	it('blocks ambiguous when two selections cover the month for the company', () => {
		const result = resolve([
			storedRow(),
			storedRow({ id: 12, effectiveFrom: '2026-10-01' }),
		]);
		expect(result.kind).toBe('blocked');
		expect(blockerCodes(result)).toContain('selection_ambiguous');
		if (result.kind === 'blocked') {
			expect(
				result.blockers.find(({ code }) => code === 'selection_ambiguous')
			).toMatchObject({ recordIds: [11, 12] });
		}
	});

	it('uses the sole covering selection across companies when no key is given', () => {
		const result = resolve([storedRow()], { companyKey: undefined });
		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.companyKey).toBe(COMPANY_KEY);
	});

	it('blocks ambiguous across companies when no key is given', () => {
		const result = resolve(
			[storedRow(), storedRow({ id: 12, companyKey: 'Other Company Pvt Ltd' })],
			{ companyKey: undefined }
		);
		expect(blockerCodes(result)).toContain('selection_ambiguous');
	});

	it('lets an explicit companyKey win over another covering company', () => {
		const result = resolve([
			storedRow({ id: 12, companyKey: 'Other Company Pvt Ltd' }),
			storedRow(),
		]);
		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.companyKey).toBe(COMPANY_KEY);
		expect(result.selection.id).toBe(11);
	});

	it('blocks an empty explicit companyKey instead of treating it as omitted', () => {
		expect(
			blockerCodes(resolve([storedRow()], { companyKey: '  ' }))
		).toContain('company_key_invalid');
	});

	it('blocks an unknown (unpinned) slab name by name', () => {
		const result = resolve([
			storedRow({ taxSlabName: 'Invented Regime: 2099' }),
		]);
		expect(blockerCodes(result)).toContain('tax_slab_unknown');
		expect(blockerCodes(result)).toContain('selection_invalid');
	});

	it('blocks a slab that is not yet effective for the slip start', () => {
		const result = resolve(
			[
				storedRow({
					effectiveFrom: '2024-04-01',
					taxSlabName: 'New Tax Regime: 2025-2026',
				}),
			],
			{
				month: '2025-03',
				payrollPeriod: {
					state: 'explicit',
					startDate: '2024-04-01',
					endDate: '2025-03-31',
				},
			}
		);
		expect(blockerCodes(result)).toContain('tax_slab_not_effective');
	});

	it('blocks an unreviewed covering selection', () => {
		const result = resolve([storedRow({ reviewedBy: null, reviewedAt: null })]);
		expect(blockerCodes(result)).toContain('selection_unreviewed');
	});

	it('blocks invalid stored terms (duplicate codes, precision, reserved TDS code)', () => {
		expect(
			blockerCodes(
				resolve([storedRow({ taxableEarningCodes: ['BASIC', 'BASIC'] })])
			)
		).toContain('selection_invalid');
		expect(blockerCodes(resolve([storedRow({ tdsPrecision: 7 })]))).toContain(
			'selection_invalid'
		);
		expect(
			blockerCodes(resolve([storedRow({ tdsComponentCode: 'gross_pay' })]))
		).toContain('selection_invalid');
		expect(
			blockerCodes(resolve([storedRow({ tdsDependsOnPaymentDays: 'yes' })]))
		).toContain('selection_invalid');
	});

	it('blocks when selection evidence is unavailable', () => {
		const result = resolvePayrollStatutorySelection(
			{ state: 'unavailable' },
			resolverInput()
		);
		expect(blockerCodes(result)).toContain('selection_unavailable');
	});

	it('blocks without explicit payroll period evidence, never deriving Apr–Mar', () => {
		expect(
			blockerCodes(
				resolve([storedRow()], { payrollPeriod: { state: 'missing' } })
			)
		).toContain('payroll_period_missing');
		expect(
			blockerCodes(
				resolve([storedRow()], { payrollPeriod: { state: 'unavailable' } })
			)
		).toContain('payroll_period_unavailable');
	});

	it('uses the persisted payroll period when caller period evidence is omitted', () => {
		const result = resolve([storedRow()], { payrollPeriod: undefined });
		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.payrollPeriod).toEqual({
			startDate: '2026-04-01',
			endDate: '2027-03-31',
			frequency: 'Monthly',
		});
		expect(result.selection).toMatchObject({
			payrollPeriodStartDate: '2026-04-01',
			payrollPeriodEndDate: '2027-03-31',
		});
	});

	it('blocks payroll_period_missing when omitted and no covering selection carries a period', () => {
		const result = resolve([], { payrollPeriod: undefined });
		expect(result.kind).toBe('blocked');
		expect(blockerCodes(result)).toContain('selection_missing');
		expect(blockerCodes(result)).toContain('payroll_period_missing');
	});

	it('blocks a slip month outside the persisted payroll period when omitted', () => {
		const result = resolve([storedRow()], {
			month: '2027-05',
			payrollPeriod: undefined,
		});
		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(
			result.blockers.some(
				({ periodFactorCode }) =>
					periodFactorCode === 'slip-period-outside-payroll-period'
			)
		).toBe(true);
	});

	it('blocks invalid persisted payroll period dates on the covering selection', () => {
		expect(
			blockerCodes(
				resolve([storedRow({ payrollPeriodEndDate: '2026-03-31' })], {
					payrollPeriod: undefined,
				})
			)
		).toContain('selection_invalid');
		expect(
			blockerCodes(
				resolve([storedRow({ payrollPeriodStartDate: '2026-02-30' })])
			)
		).toContain('selection_invalid');
	});

	it('propagates period-factor blockers (missing joining date)', () => {
		const result = resolve([storedRow()], {
			joiningDate: { state: 'missing' },
		});
		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		const blocker = result.blockers.find(
			({ code }) => code === 'period_factor_blocked'
		);
		expect(blocker?.periodFactorCode).toBe('missing-joining-date');
	});

	it('propagates unsupported-frequency blockers from the period factor', () => {
		const result = resolve([storedRow()], {
			payrollPeriod: {
				state: 'explicit',
				startDate: '2026-04-01',
				endDate: '2027-03-31',
				frequency: 'Weekly',
			},
		});
		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(
			result.blockers.some(
				({ periodFactorCode }) =>
					periodFactorCode === 'unsupported-payroll-frequency'
			)
		).toBe(true);
	});

	it('blocks an invalid month', () => {
		expect(
			blockerCodes(resolve([storedRow()], { month: '2026-13' }))
		).toContain('invalid-month');
	});
});

describe('payrollStatutorySelectionCommandSchema', () => {
	const validCommand = {
		companyKey: COMPANY_KEY,
		taxSlabName: 'New Tax Regime: 2025-2026',
		effectiveFrom: '2026-04-01',
		effectiveTo: null,
		payrollPeriodStartDate: '2026-04-01',
		payrollPeriodEndDate: '2027-03-31',
		taxableEarningCodes: ['TAXABLE'],
		tdsComponentCode: 'INCOME_TAX',
		tdsPrecision: 2,
		tdsDependsOnPaymentDays: false,
		componentNames: { TAXABLE: 'Taxable Salary' },
		target: null,
	};

	it('accepts a valid command', () => {
		expect(
			payrollStatutorySelectionCommandSchema.safeParse(validCommand).success
		).toBe(true);
	});

	it('rejects unknown slabs, empty company, duplicates, reserved codes, and precision out of range', () => {
		const reject = (overrides: Record<string, unknown>) =>
			payrollStatutorySelectionCommandSchema.safeParse({
				...validCommand,
				...overrides,
			}).success;
		expect(reject({ taxSlabName: 'Invented Regime: 2099' })).toBe(false);
		expect(reject({ companyKey: '   ' })).toBe(false);
		expect(reject({ taxableEarningCodes: ['BASIC', 'BASIC'] })).toBe(false);
		expect(reject({ taxableEarningCodes: [] })).toBe(false);
		expect(reject({ taxableEarningCodes: ['gross_pay'] })).toBe(false);
		expect(reject({ tdsComponentCode: 'payment_days' })).toBe(false);
		expect(reject({ tdsComponentCode: 'TAXABLE' })).toBe(false);
		expect(reject({ tdsPrecision: 7 })).toBe(false);
		expect(reject({ tdsPrecision: -1 })).toBe(false);
		expect(reject({ effectiveTo: '2026-03-31' })).toBe(false);
		expect(reject({ componentNames: { TAXABLE: '  ' } })).toBe(false);
		expect(reject({ payrollPeriodEndDate: '2026-03-31' })).toBe(false);
		expect(reject({ payrollPeriodStartDate: '2026-02-30' })).toBe(false);
		expect(reject({ payrollPeriodStartDate: undefined })).toBe(false);
		expect(reject({ effectiveFrom: '2028-01-01' })).toBe(false);
	});
});

// ── Writer (fake connection) ─────────────────────────────────────────────

function rawRow(overrides: Record<string, unknown> = {}) {
	return {
		id: 11,
		company_key: COMPANY_KEY,
		effective_from: '2026-04-01',
		effective_to: null,
		payroll_period_start_date: '2026-04-01',
		payroll_period_end_date: '2027-03-31',
		tax_slab_name: 'New Tax Regime: 2025-2026',
		taxable_earning_codes: ['TAXABLE'],
		tds_component_code: 'INCOME_TAX',
		tds_precision: 2,
		tds_depends_on_payment_days: 0,
		component_names: { TAXABLE: 'Taxable Salary' },
		reviewed_by: 7,
		reviewed_at: '2026-04-02 10:00:00',
		version: 1,
		review_history: '[]',
		...overrides,
	};
}

/** Drizzle sends `{ sql, ... }` plus params to `connection.query`. Queue
 * answers in statement order (`[rowsOrHeader, fields]`) and record the SQL. */
function fakeConnection(responses: readonly unknown[]) {
	const sqlCalls: string[] = [];
	const queue = [...responses];
	const query = vi.fn(async (input: unknown) => {
		if (typeof input === 'string') return [[], []];
		sqlCalls.push((input as { sql: string }).sql);
		const next = queue.shift();
		if (next instanceof Error) throw next;
		if (next === undefined) throw new Error('fake connection queue exhausted');
		return next;
	});
	const execute = vi.fn(async () => [{ insertId: 0, affectedRows: 1 }, []]);
	const connection = { query, execute } as unknown as PoolConnection;
	return { connection, query, sqlCalls };
}

const selectRows = (rows: unknown[]) => [rows, []];
const insertHeader = [{ insertId: 42, affectedRows: 1 }, []];
const updateHeader = [{ affectedRows: 1 }, []];
const anchorRows = selectRows([{ id: 3 }]);

const validCommand = {
	companyKey: COMPANY_KEY,
	taxSlabName: 'New Tax Regime: 2025-2026',
	effectiveFrom: '2026-04-01',
	effectiveTo: null,
	payrollPeriodStartDate: '2026-04-01',
	payrollPeriodEndDate: '2027-03-31',
	taxableEarningCodes: ['TAXABLE'],
	tdsComponentCode: 'INCOME_TAX',
	tdsPrecision: 2,
	tdsDependsOnPaymentDays: false,
	componentNames: { TAXABLE: 'Taxable Salary' },
	target: null,
};

describe('recordPayrollStatutorySelection', () => {
	it('inserts a reviewed selection into an empty table', async () => {
		const { connection, sqlCalls } = fakeConnection([
			anchorRows,
			selectRows([]),
			insertHeader,
		]);
		const recorded = await recordPayrollStatutorySelection(
			connection,
			validCommand,
			7
		);
		expect(recorded).toMatchObject({
			id: 42,
			version: 1,
			companyKey: COMPANY_KEY,
			taxSlabName: 'New Tax Regime: 2025-2026',
			payrollPeriodStartDate: '2026-04-01',
			payrollPeriodEndDate: '2027-03-31',
			reviewedBy: 7,
		});
		expect(
			sqlCalls.some(
				(text) =>
					text.includes('INSERT INTO payroll_statutory_selections') &&
					text.includes('payroll_period_start_date') &&
					text.includes('payroll_period_end_date')
			)
		).toBe(true);
		expect(sqlCalls[0]).toContain('payroll_statutory_company_settings');
		expect(sqlCalls[0]).toContain('FOR UPDATE');
	});

	it('refuses moving reviewed payroll period dates on a target revision', async () => {
		const { connection } = fakeConnection([anchorRows, selectRows([rawRow()])]);
		await expect(
			recordPayrollStatutorySelection(
				connection,
				{
					...validCommand,
					payrollPeriodStartDate: '2026-05-01',
					target: { id: 11, version: 1 },
				},
				7
			)
		).rejects.toMatchObject({
			code: 'payroll_statutory_selection_reviewed_dates',
			status: 422,
		});
	});

	it('refuses an overlap that is not a sole open-ended predecessor', async () => {
		const { connection } = fakeConnection([
			anchorRows,
			selectRows([rawRow({ effective_to: '2026-12-31' })]),
		]);
		await expect(
			recordPayrollStatutorySelection(connection, validCommand, 7)
		).rejects.toMatchObject({
			code: 'payroll_statutory_selection_overlap',
			status: 409,
		});
	});

	it('closes a sole open-ended predecessor and inserts the successor', async () => {
		const { connection, sqlCalls } = fakeConnection([
			anchorRows,
			selectRows([rawRow()]),
			updateHeader,
			insertHeader,
		]);
		const recorded = await recordPayrollStatutorySelection(
			connection,
			{
				...validCommand,
				effectiveFrom: '2027-04-01',
				payrollPeriodStartDate: '2027-04-01',
				payrollPeriodEndDate: '2028-03-31',
			},
			7
		);
		expect(recorded).toMatchObject({ id: 42, version: 1 });
		expect(
			sqlCalls.some(
				(text) =>
					text.includes('UPDATE payroll_statutory_selections') &&
					text.includes('effective_to')
			)
		).toBe(true);
	});

	it('refuses moving reviewed dates on a target revision', async () => {
		const { connection } = fakeConnection([anchorRows, selectRows([rawRow()])]);
		await expect(
			recordPayrollStatutorySelection(
				connection,
				{
					...validCommand,
					effectiveFrom: '2026-05-01',
					target: { id: 11, version: 1 },
				},
				7
			)
		).rejects.toBeInstanceOf(PayrollStatutorySelectionError);
	});

	it('refuses a stale target version', async () => {
		const { connection } = fakeConnection([anchorRows, selectRows([rawRow()])]);
		await expect(
			recordPayrollStatutorySelection(
				connection,
				{ ...validCommand, target: { id: 11, version: 9 } },
				7
			)
		).rejects.toMatchObject({ status: 409 });
	});

	it('rejects an invalid actor and invalid input before any write', async () => {
		const { connection, query } = fakeConnection([]);
		await expect(
			recordPayrollStatutorySelection(connection, validCommand, 0)
		).rejects.toMatchObject({ status: 401 });
		await expect(
			recordPayrollStatutorySelection(
				connection,
				{ ...validCommand, tdsPrecision: 9 },
				7
			)
		).rejects.toMatchObject({ status: 400 });
		expect(query).not.toHaveBeenCalled();
	});

	it('rejects a company with no company-settings anchor row', async () => {
		const { connection, query } = fakeConnection([selectRows([])]);
		await expect(
			recordPayrollStatutorySelection(connection, validCommand, 7)
		).rejects.toMatchObject({
			code: 'payroll_statutory_selection_company_unknown',
			status: 422,
		});
		expect(query).toHaveBeenCalledTimes(1);
	});

	it('maps anchor lock waits to a 409 conflict', async () => {
		const lockError = Object.assign(new Error('Lock wait timeout'), {
			code: 'ER_LOCK_WAIT_TIMEOUT',
			errno: 1205,
		});
		const { connection } = fakeConnection([lockError]);
		await expect(
			recordPayrollStatutorySelection(connection, validCommand, 7)
		).rejects.toMatchObject({
			code: 'payroll_statutory_selection_conflict',
			status: 409,
		});
	});
});

// ── Reader ────────────────────────────────────────────────────────────────

describe('readPayrollStatutorySelection', () => {
	it('blocks as unavailable when the read fails, issuing only a SELECT', async () => {
		const { connection, sqlCalls } = fakeConnection([
			new Error('connection lost'),
		]);
		const result = await readPayrollStatutorySelection(
			connection,
			resolverInput()
		);
		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(
			result.blockers.some(({ code }) => code === 'selection_unavailable')
		).toBe(true);
		for (const text of sqlCalls) {
			expect(text).toContain('SELECT');
			expect(text.toUpperCase()).not.toContain('INSERT');
			expect(text.toUpperCase()).not.toContain('UPDATE');
		}
	});

	it('consumes the persisted payroll period when caller evidence is omitted', async () => {
		const { connection, sqlCalls } = fakeConnection([selectRows([rawRow()])]);
		const result = await readPayrollStatutorySelection(
			connection,
			resolverInput({ payrollPeriod: undefined })
		);
		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.payrollPeriod).toEqual({
			startDate: '2026-04-01',
			endDate: '2027-03-31',
			frequency: 'Monthly',
		});
		expect(result.selection).toMatchObject({
			payrollPeriodStartDate: '2026-04-01',
			payrollPeriodEndDate: '2027-03-31',
		});
		expect(sqlCalls[0]).toContain('payroll_period_start_date');
		expect(sqlCalls[0]).toContain('payroll_period_end_date');
	});

	it('lists stored selections with period fields, passing unknown terms through', async () => {
		const { connection, sqlCalls } = fakeConnection([
			selectRows([
				rawRow(),
				rawRow({
					id: 12,
					company_key: 'Other Company Pvt Ltd',
					payroll_period_start_date: '2025-04-01',
					payroll_period_end_date: '2026-03-31',
					tax_slab_name: 'Invented Regime: 2099',
					reviewed_by: null,
					reviewed_at: null,
				}),
			]),
		]);
		const rows = await listPayrollStatutorySelections(connection);
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			companyKey: COMPANY_KEY,
			payrollPeriodStartDate: '2026-04-01',
			payrollPeriodEndDate: '2027-03-31',
		});
		expect(rows[1]).toMatchObject({
			companyKey: 'Other Company Pvt Ltd',
			payrollPeriodStartDate: '2025-04-01',
			payrollPeriodEndDate: '2026-03-31',
			taxSlabName: 'Invented Regime: 2099',
			reviewedBy: null,
		});
		expect(sqlCalls[0]).toContain('SELECT');
		expect(sqlCalls[0]).toContain('ORDER BY company_key ASC');
	});

	it('lists only one company when a companyKey is supplied', async () => {
		const { connection, sqlCalls } = fakeConnection([selectRows([rawRow()])]);
		const rows = await listPayrollStatutorySelections(connection, COMPANY_KEY);
		expect(rows).toHaveLength(1);
		expect(sqlCalls[0]).toContain('WHERE company_key');
	});
});

// ── Captured composition ──────────────────────────────────────────────────

const companyRecord: StatutoryCompanySettingsRecord = {
	id: 3,
	companyKey: COMPANY_KEY,
	effectiveFrom: '2026-04-01',
	effectiveTo: null,
	settings: {
		epfEnabled: false,
		esicEnabled: false,
		professionalTaxEnabled: false,
		lwfEnabled: false,
		multiCompanyEnabled: false,
	},
	reviewedBy: 7,
	reviewedAt: '2026-04-02 10:00:00',
	version: 2,
};

const eligibilityRecord: StatutoryEmployeeEligibilityRecord = {
	id: 5,
	employeeId: 42,
	effectiveFrom: '2026-04-01',
	effectiveTo: null,
	eligibility: {
		epfApplicable: false,
		contributeOnActualPfWage: false,
		isPersonWithDisability: false,
		lwfExempted: false,
		employmentState: 'Karnataka',
		vpf: null,
	},
	reviewedBy: 7,
	reviewedAt: '2026-04-02 10:00:00',
	version: 1,
};

function openingRecord(
	id: number,
	openings: StatutoryOpenings
): StatutoryOpeningRecord {
	return {
		id,
		employeeId: 42,
		fiscalYearStart: '2026-04-01',
		openings,
		reviewedBy: 7,
		reviewedAt: '2026-10-01 09:00:00',
		version: 1,
	};
}

const slip = (
	slipId: number,
	month: string,
	taxDeducted: string | null
): RecordedSlipEvidence => ({
	slipId,
	month,
	taxDeducted,
	paymentStatus: 'paid',
});

const midyearSlips: RecordedSlipEvidence[] = [
	slip(101, '2026-06', '14000'),
	slip(102, '2026-07', '12000'),
	slip(103, '2026-08', '12000'),
	slip(104, '2026-09', '12000'),
];

const midyearOpening = openingRecord(9, {
	taxableEarningsOpening: {
		amount: '960000',
		coversFromMonth: '2026-04-01',
		coversThroughMonth: '2026-09-01',
	},
	taxDeductedOpening: {
		amount: '12000',
		coversFromMonth: '2026-04-01',
		coversThroughMonth: '2026-05-01',
	},
	professionalTaxOpening: null,
	otherIncomes: '0',
});

describe('captured midyear composition through the resolver', () => {
	it('reproduces TDS 23120 via buildStatutoryPayrollInputs and the pipeline', () => {
		const resolved = resolve([storedRow()]);
		expect(resolved.kind).toBe('ready');
		if (resolved.kind !== 'ready') return;

		const evidence: StatutoryPayrollEvidenceInput = {
			employeeId: 42,
			companyKey: resolved.companyKey,
			period: { startDate: '2026-10-01', endDate: '2026-10-31' },
			company: selectStatutoryCompanySettings([companyRecord], '2026-10-01'),
			employeeEligibility: selectStatutoryEmployeeEligibility(
				[eligibilityRecord],
				'2026-10-01'
			),
			openings: { state: 'read', records: [midyearOpening] },
			recordedSlips: { state: 'read', slips: midyearSlips },
			employment: {
				state: 'read',
				joiningDate: '2020-01-01',
				hireDate: null,
				exitDate: null,
				gender: 'Female',
			},
			incomeTax: resolved.incomeTax,
		};
		const built = buildStatutoryPayrollInputs(evidence);
		expect(built.kind).toBe('ready');
		if (built.kind !== 'ready') return;

		const fixed = (code: string, amount: string): PayrollComponent => ({
			code,
			amount: { kind: 'fixed', value: amount },
			dependsOnPaymentDays: true,
			excludeFromTotal: false,
			statistical: false,
			removeIfZero: false,
			roundToInteger: false,
			precision: 2,
		});
		const structure: PayrollCalculationInput = {
			pay: { kind: 'monthly' },
			paymentDays: '31',
			totalWorkingDays: '31',
			rounding: 'commercial',
			components: { earnings: [fixed('TAXABLE', '180000')] },
		};
		const result = calculatePayrollWithIndiaStatutory({
			structure,
			period: { startDate: '2026-10-01', endDate: '2026-10-31' },
			company: built.inputs.company,
			employee: built.inputs.employee,
			incomeTax: built.inputs.incomeTax,
			componentNames: resolved.componentNames,
		});
		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;
		expect(
			result.slip.deductions
				.find(({ code }) => code === 'INCOME_TAX')
				?.amount.toString()
		).toBe('23120');
	});
});
