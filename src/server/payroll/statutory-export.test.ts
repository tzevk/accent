import type { PoolConnection } from 'mysql2/promise';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	mockReadProvenance: vi.fn(),
}));

vi.mock('./slip-provenance', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./slip-provenance')>();
	return {
		...actual,
		readPayrollSlipProvenanceBySlipId: mocks.mockReadProvenance,
	};
});

import {
	buildStatutoryExportFile,
	buildReviewedTaxReturnExportFile,
	indianQuarterOfMonth,
	loadStatutoryExportReport,
	parseStatutoryExportQuery,
	reviewedTaxReturnEvidenceSchema,
	type StatutoryExportReport,
	type StatutoryExportQuery,
} from './statutory-export';
import {
	PayrollSlipProvenanceError,
	type StoredPayrollSlipProvenance,
} from './slip-provenance';

const COMPANY = 'Accent Techno Solutions Pvt Ltd';
/** Drizzle sends `{ sql, ... }` plus params to `connection.query`. Queue
 * answers in statement order (`[rowsOrHeader, fields]`). */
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
	return { connection, sqlCalls, query };
}

const selectRows = (rows: unknown[]) => [rows, []];

function companyRow(overrides: Record<string, unknown> = {}) {
	return {
		company_name: COMPANY,
		pan_number: 'AAECE1234F',
		gstin: '27AAECE1234F1Z5',
		address: '1 Industrial Estate',
		city: 'Pune',
		state: 'Maharashtra',
		country: 'India',
		postal_code: '411001',
		email: 'payroll@example.invalid',
		phone: '+91 20 0000 0000',
		mobile_number: null,
		...overrides,
	};
}

function slipRow(overrides: Record<string, unknown> = {}) {
	return {
		slip_id: 501,
		employee_id: 42,
		slip_month: '2026-06-01',
		gross: '100000.00',
		total_earnings: '100000.00',
		pf_employee: '1800.00',
		esic_employee: '0.00',
		tds: '1000.00',
		payment_status: 'paid',
		payment_date: '2026-06-30',
		payable_days: '30',
		days_absent: '0',
		lop_days: '0',
		employee_code: 'EMP001',
		first_name: 'Asha',
		middle_name: null,
		last_name: 'Rao',
		department: 'Engineering',
		designation: 'Engineer',
		position: null,
		uan: '100000000001',
		esi_no: 'ESI123',
		pan: 'ABCDE1234F',
		joining_date: '2020-01-01',
		hire_date: '2020-01-01',
		exit_date: null,
		...overrides,
	};
}

type DeductionLineFixture = {
	code: string;
	amount: string;
	defaultAmount: string;
	excludeFromTotal: boolean;
	precision: number;
};
function line(code: string, amount: string) {
	return {
		code,
		amount,
		defaultAmount: amount,
		excludeFromTotal: false,
		precision: 2,
	};
}

function provenanceFixture(
	overrides: {
		employee?: Record<string, unknown>;
		deductions?: DeductionLineFixture[];
		month?: string;
		companyKey?: string | null;
	} = {}
): StoredPayrollSlipProvenance {
	const month = overrides.month ?? '2026-06';
	const payload = {
		schemaVersion: 1,
		month,
		companyKey:
			overrides.companyKey === null
				? undefined
				: (overrides.companyKey ?? COMPANY),
		calculator: {
			calculatorId: 'test-calculator',
			calculatorVersion: 1,
			baseline: { frappe: 'f', erpnext: 'e', hrms: 'h', indiaPayroll: 'i' },
		},
		settings: {},
		paymentDays: '30',
		totalWorkingDays: '30',
		payBasis: 'monthly',
		agreement: { agreementId: 1, agreementVersion: 1 },
		submittedTimesheet: {
			state: 'missing',
			submissionId: null,
			revision: null,
			payableHours: null,
		},
		components: {
			earnings: [],
			deductions: overrides.deductions ?? [
				line('PF', '1800.00'),
				line('ESI', '0.00'),
				line('LWF_CODE', '25.00'),
			],
			employerContributions: [],
			statistical: [],
		},
		totals: {
			grossPay: '100000.00',
			totalDeductions: '2825.00',
			netPay: '97175.00',
			roundedNetPay: '97175.00',
			employerContributionTotal: '0.00',
			periodCtc: '100000.00',
		},
		statutoryProvenance: {
			period: {
				startDate: `${month}-01`,
				endDate: `${month}-30`,
			},
			employee: {
				epfApplicable: true,
				contributeOnActualPfWage: false,
				isPersonWithDisability: false,
				lwfExempted: false,
				employmentState: 'Maharashtra',
				gender: 'Female',
				joiningDate: '2020-01-01',
				relievingDate: null,
				vpf: null,
				...overrides.employee,
			},
			componentNames: {
				BASIC: 'Basic',
				PF: 'Provident Fund',
				ESI: 'Employee State Insurance',
				LWF_CODE: 'Labour Welfare Fund',
			},
			derivedEarnings: [
				{
					code: 'BASIC',
					name: 'Basic',
					amount: '60000.00',
					defaultAmount: '60000.00',
					statistical: false,
					excludeFromTotal: false,
				},
				{
					code: 'HRA',
					name: 'House Rent Allowance',
					amount: '20000.00',
					defaultAmount: '20000.00',
					statistical: false,
					excludeFromTotal: false,
				},
			],
		},
	};
	return {
		id: 1,
		slipId: 501,
		employeeId: 42,
		month: `${month}-01`,
		provenanceVersion: 1,
		calculator: payload.calculator,
		agreement: payload.agreement,
		submittedTimesheet: payload.submittedTimesheet,
		recordedBy: null,
		createdAt: null,
		payload,
	} as unknown as StoredPayrollSlipProvenance;
}

function reviewedEvidenceFixture() {
	return {
		deductor: {
			name: 'ACME PRIVATE LIMITED',
			tan: 'MUMW03366G',
			pan: 'AAACA1234Z',
			branch: 'HO',
			gstin: '24AAACA1234Z1ZP',
			typeCode: 'K',
			email: 'tds@acme.test',
			contactCountryCode: '91',
			contactNumber: '9876543210',
			flatDoorBlockNumber: 'A-901',
			postOffice: 'NAVRANGPURA',
			roadStreet: 'RELIEF ROAD',
			areaLocality: 'CBD',
			district: 'AHMEDABAD',
			state: 'GUJARAT',
			postalCode: '380001',
			country: 'INDIA',
		},
		responsiblePerson: {
			name: 'Tony Stark',
			pan: 'DKLPT3483J',
			designation: 'MANAGER',
		},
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
}

const QUERY: StatutoryExportQuery = {
	month: '2026-06',
	company: COMPANY,
	format: null,
	quarter: 'Q1',
};

function readyResponses(slipOverrides: Record<string, unknown> = {}) {
	const slip = slipRow(slipOverrides);
	return [
		selectRows([companyRow()]),
		selectRows([{ status: 'finalized' }]),
		selectRows([slip]),
		selectRows([
			{ year: 2026, month: 4, status: 'finalized' },
			{ year: 2026, month: 5, status: 'finalized' },
			{ year: 2026, month: 6, status: 'finalized' },
		]),
		selectRows([slip]),
	];
}

function formatEntry(report: StatutoryExportReport, format: string) {
	const entry = report.formats.find((f) => f.format === format);
	if (!entry) throw new Error(`missing format entry ${format}`);
	return entry;
}

describe('parseStatutoryExportQuery', () => {
	it('accepts month, company, and format with a derived quarter', () => {
		const parsed = parseStatutoryExportQuery(
			new URLSearchParams('month=2027-01&company=Acme&format=ecr')
		);
		expect(parsed).toEqual({
			month: '2027-01',
			company: 'Acme',
			format: 'ecr',
			quarter: 'Q4',
		});
	});

	it('accepts companyKey as an alias and normalizes YYYY-MM-01', () => {
		const parsed = parseStatutoryExportQuery(
			new URLSearchParams('month=2026-04-01&companyKey=Acme')
		);
		expect(parsed.month).toBe('2026-04');
		expect(parsed.company).toBe('Acme');
		expect(parsed.format).toBeNull();
		expect(parsed.quarter).toBe('Q1');
	});

	it('rejects conflicting company params, bad months, and stray quarters', () => {
		const expectCode = (qs: string, code: string) =>
			expect(() => parseStatutoryExportQuery(new URLSearchParams(qs))).toThrow(
				expect.objectContaining({ code, status: 400 })
			);
		expectCode(
			'month=2026-04&company=Acme&companyKey=Other',
			'conflicting_company_params'
		);
		expectCode('month=2026-13&company=Acme', 'invalid_month');
		expectCode('company=Acme', 'invalid_month');
		expectCode('month=2026-04', 'invalid_company');
		expectCode('month=2026-04&company=Acme&format=pdf', 'invalid_format');
		expectCode(
			'month=2026-04&company=Acme&format=ecr&quarter=Q1',
			'invalid_quarter'
		);
		expectCode(
			'month=2026-04&company=Acme&format=tds-review-json&quarter=Q2',
			'quarter_month_mismatch'
		);
	});

	it('derives Indian fiscal-year quarters from the payroll month', () => {
		expect(indianQuarterOfMonth('2026-04')).toBe('Q1');
		expect(indianQuarterOfMonth('2026-09')).toBe('Q2');
		expect(indianQuarterOfMonth('2026-12')).toBe('Q3');
		expect(indianQuarterOfMonth('2027-02')).toBe('Q4');
	});
});

describe('loadStatutoryExportReport', () => {
	beforeEach(() => {
		mocks.mockReadProvenance.mockReset();
		mocks.mockReadProvenance.mockImplementation(async () =>
			provenanceFixture()
		);
	});

	it('reports ready register formats from saved provenance evidence', async () => {
		const { connection } = fakeConnection(readyResponses());
		const report = await loadStatutoryExportReport(connection, QUERY);

		expect(report.month).toBe('2026-06');
		expect(report.run).toEqual({ status: 'finalized' });
		expect(report.scope.inScopeSlipCount).toBe(1);
		expect(report.scope.excludedSlips).toEqual([]);
		expect(report.limits.map((l) => l.code)).toContain(
			'identity_fields_at_export_time'
		);

		const ecr = formatEntry(report, 'ecr');
		expect(ecr.status).toBe('ready');
		expect(ecr.kind).toBe('filing-file');
		expect(ecr.officialFiling).toBe(false);
		expect(ecr.rowCount).toBe(1);
		expect(ecr.filename).toContain('.txt');

		const esic = formatEntry(report, 'esic-register');
		expect(esic.status).toBe('ready');
		expect(esic.kind).toBe('operator-review-register');

		const lwf = formatEntry(report, 'lwf-register');
		expect(lwf.status).toBe('ready');

		// No TAN, responsible person, or challan evidence is stored, so the
		// offline tax review is blocked with the builder's named blockers.
		for (const format of ['tds-review-json', 'tds-review-xlsx']) {
			const entry = formatEntry(report, format);
			expect(entry.status).toBe('blocked');
			expect(entry.kind).toBe('offline-tax-review');
			expect(entry.officialFiling).toBe(false);
			expect(entry.notGeneratedArtifacts?.length).toBeGreaterThan(0);
			expect(
				entry.blockers.some((b) =>
					/tan|challan|responsible/i.test(`${b.code} ${b.message}`)
				)
			).toBe(true);
			expect(entry.limits.map((l) => l.code)).toContain(
				'tds_challans_not_recorded'
			);
		}
	});

	it('blocks every provenance format when a slip has no saved provenance', async () => {
		mocks.mockReadProvenance.mockResolvedValue(null);
		const { connection } = fakeConnection(readyResponses());
		const report = await loadStatutoryExportReport(connection, QUERY);

		for (const format of ['ecr', 'esic-register', 'lwf-register']) {
			const entry = formatEntry(report, format);
			expect(entry.status, format).toBe('blocked');
			expect(
				entry.blockers.some(
					(b) => b.code === 'provenance_missing' && b.employeeId === 'EMP001'
				),
				format
			).toBe(true);
		}
	});

	it('blocks only the ECR when the UAN is not recorded', async () => {
		const { connection } = fakeConnection(readyResponses({ uan: null }));
		const report = await loadStatutoryExportReport(connection, QUERY);

		const ecr = formatEntry(report, 'ecr');
		expect(ecr.status).toBe('blocked');
		expect(ecr.blockers.map((b) => b.code)).toContain('uan_missing');
		expect(formatEntry(report, 'esic-register').status).toBe('ready');
	});

	it('blocks the ECR on a recorded line/column amount mismatch', async () => {
		const { connection } = fakeConnection(
			readyResponses({ pf_employee: '999.00' })
		);
		const report = await loadStatutoryExportReport(connection, QUERY);

		const ecr = formatEntry(report, 'ecr');
		expect(ecr.status).toBe('blocked');
		expect(
			ecr.blockers.some(
				(b) => b.code === 'amount_mismatch' && b.field === 'pf_employee'
			)
		).toBe(true);
	});

	it('blocks the LWF register when the recorded employment state is missing', async () => {
		mocks.mockReadProvenance.mockResolvedValue(
			provenanceFixture({ employee: { employmentState: null } })
		);
		const { connection } = fakeConnection(readyResponses());
		const report = await loadStatutoryExportReport(connection, QUERY);

		const lwf = formatEntry(report, 'lwf-register');
		expect(lwf.status).toBe('blocked');
		expect(lwf.blockers.map((b) => b.code)).toContain('lwf_state_missing');
		expect(formatEntry(report, 'ecr').status).toBe('ready');
	});

	it('names an unverifiable stored provenance row as evidence_invalid', async () => {
		mocks.mockReadProvenance.mockRejectedValue(
			new PayrollSlipProvenanceError(
				'stored_provenance_invalid',
				'Stored provenance payload is invalid (totals).'
			)
		);
		const { connection } = fakeConnection(readyResponses());
		const report = await loadStatutoryExportReport(connection, QUERY);

		for (const format of ['ecr', 'tds-review-json']) {
			expect(
				formatEntry(report, format).blockers.some(
					(b) => b.code === 'evidence_invalid' && b.slipId === 501
				),
				format
			).toBe(true);
		}
	});

	it('refuses the month until its Payroll Run is finalized or paid', async () => {
		const { connection } = fakeConnection([
			selectRows([companyRow()]),
			selectRows([{ status: 'draft' }]),
			selectRows([slipRow()]),
			selectRows([
				{ year: 2026, month: 4, status: 'finalized' },
				{ year: 2026, month: 5, status: 'finalized' },
				{ year: 2026, month: 6, status: 'draft' },
			]),
			selectRows([slipRow()]),
		]);
		const report = await loadStatutoryExportReport(connection, QUERY);

		expect(report.scope.inScopeSlipCount).toBe(0);
		expect(report.scope.excludedSlips).toEqual([
			expect.objectContaining({
				slipId: 501,
				reason: 'payroll_run_not_finalized',
			}),
		]);
		for (const entry of report.formats) {
			expect(entry.status, entry.format).toBe('blocked');
			expect(
				entry.blockers.some((b) => b.code === 'payroll_run_not_finalized'),
				entry.format
			).toBe(true);
		}
	});

	it('excludes unpaid slips by name and blocks on no in-scope slips', async () => {
		const { connection } = fakeConnection(
			readyResponses({ payment_status: 'pending' })
		);
		const report = await loadStatutoryExportReport(connection, QUERY);

		expect(report.scope.inScopeSlipCount).toBe(0);
		expect(report.scope.excludedSlips).toEqual([
			expect.objectContaining({
				slipId: 501,
				paymentStatus: 'pending',
				reason: 'payment_status_not_finalized',
			}),
		]);
		expect(formatEntry(report, 'ecr').blockers.map((b) => b.code)).toContain(
			'no_in_scope_slips'
		);
		expect(mocks.mockReadProvenance).not.toHaveBeenCalled();
	});

	it('blocks every format when the company identity is not recorded', async () => {
		const { connection } = fakeConnection([
			selectRows([]),
			selectRows([{ status: 'finalized' }]),
			selectRows([slipRow()]),
			selectRows([
				{ year: 2026, month: 4, status: 'finalized' },
				{ year: 2026, month: 5, status: 'finalized' },
				{ year: 2026, month: 6, status: 'finalized' },
			]),
			selectRows([slipRow()]),
		]);
		const report = await loadStatutoryExportReport(connection, QUERY);

		for (const entry of report.formats) {
			expect(entry.status, entry.format).toBe('blocked');
			expect(
				entry.blockers.some((b) => b.code === 'company_not_found'),
				entry.format
			).toBe(true);
		}
	});
});

describe('buildStatutoryExportFile', () => {
	beforeEach(() => {
		mocks.mockReadProvenance.mockReset();
		mocks.mockReadProvenance.mockImplementation(async () =>
			provenanceFixture()
		);
	});

	it('downloads the ECR built from recorded slip evidence', async () => {
		const { connection } = fakeConnection(readyResponses());
		const result = await buildStatutoryExportFile(connection, {
			...QUERY,
			format: 'ecr',
		});

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') throw new Error('expected ready file');
		expect(result.filename.endsWith('.txt')).toBe(true);
		expect(result.rowCount).toBe(1);
		expect(result.body).toContain('100000000001#~#ASHA RAO#~#100000#~#15000');
	});

	it('returns the tax review blockers instead of a fabricated workbook', async () => {
		const { connection } = fakeConnection(readyResponses());
		const result = await buildStatutoryExportFile(connection, {
			...QUERY,
			format: 'tds-review-xlsx',
		});

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') throw new Error('expected blocked');
		expect(result.blockers.map((b) => b.code)).toContain(
			'tds_reviewed_evidence_required'
		);
		expect(result.blockers.length).toBeGreaterThan(0);
		expect(result.report.month).toBe('2026-06');
	});

	it('requires a format for a file download', async () => {
		const { connection } = fakeConnection([]);
		await expect(
			buildStatutoryExportFile(connection, QUERY)
		).rejects.toMatchObject({ code: 'invalid_format', status: 400 });
		expect(connection).toBeDefined();
	});

	it('builds the offline review from reviewed evidence plus recorded slips', async () => {
		const evidence = reviewedTaxReturnEvidenceSchema.parse(
			reviewedEvidenceFixture()
		);
		const json = await buildReviewedTaxReturnExportFile(
			fakeConnection(readyResponses()).connection,
			{ ...QUERY, format: 'tds-review-json' },
			evidence
		);
		expect(json.kind).toBe('ready');
		if (json.kind !== 'ready') throw new Error('expected ready review');
		expect(json.filename.endsWith('-sheet.json')).toBe(true);
		expect(json.body).toContain('form138_workbook');

		const xlsx = await buildReviewedTaxReturnExportFile(
			fakeConnection(readyResponses()).connection,
			{ ...QUERY, format: 'tds-review-xlsx' },
			evidence
		);
		expect(xlsx.kind).toBe('ready');
		if (xlsx.kind !== 'ready') throw new Error('expected ready review');
		expect(xlsx.filename.endsWith('.xlsx')).toBe(true);
		expect(xlsx.body).toBeInstanceOf(Uint8Array);
		expect((xlsx.body as Uint8Array).length).toBeGreaterThan(0);
	});

	it('rejects reviewed evidence for non-TDS formats', async () => {
		const evidence = reviewedTaxReturnEvidenceSchema.parse(
			reviewedEvidenceFixture()
		);
		await expect(
			buildReviewedTaxReturnExportFile(
				fakeConnection([]).connection,
				{ ...QUERY, format: 'ecr' },
				evidence
			)
		).rejects.toMatchObject({ code: 'invalid_format', status: 400 });
	});

	it('schema rejects request-supplied deductions and unbounded amounts', () => {
		const fixture = reviewedEvidenceFixture();
		expect(
			reviewedTaxReturnEvidenceSchema.safeParse({
				...fixture,
				deductees: [],
			}).success
		).toBe(false);
		const { taxUtilisedByEarlierReturns: _utilised, ...challan } =
			fixture.challans[0]!;
		expect(
			reviewedTaxReturnEvidenceSchema.safeParse({
				...fixture,
				challans: [challan],
			}).success
		).toBe(false);
		expect(
			reviewedTaxReturnEvidenceSchema.safeParse({
				...fixture,
				challans: [{ ...fixture.challans[0], tdsAmount: '-5' }],
			}).success
		).toBe(false);
	});

	it('fails closed when the frozen companyKey does not match the company record', async () => {
		mocks.mockReadProvenance.mockResolvedValue(
			provenanceFixture({ companyKey: 'Other Company Pvt Ltd' })
		);
		const { connection } = fakeConnection(readyResponses());
		const report = await loadStatutoryExportReport(connection, QUERY);

		expect(report.scope.inScopeSlipCount).toBe(0);
		expect(report.scope.excludedSlips).toEqual([
			expect.objectContaining({
				slipId: 501,
				reason: 'company_slip_mismatch',
			}),
		]);
		const ecr = formatEntry(report, 'ecr');
		expect(ecr.status).toBe('blocked');
		expect(
			ecr.blockers.some(
				(b) => b.code === 'company_slip_mismatch' && b.field === 'companyKey'
			)
		).toBe(true);
	});

	it('admits a transferred employee by frozen companyKey in SQL selection', async () => {
		// The employee's current company is not selected by the service; the
		// frozen provenance companyKey carries the proof. The SQL text is
		// the admission contract: frozen-key equality admits regardless of
		// current company, legacy no-key rows only on current-company
		// match, and known other-company keys never.
		const { connection, sqlCalls } = fakeConnection(readyResponses());
		const report = await loadStatutoryExportReport(connection, QUERY);

		expect(formatEntry(report, 'ecr').status).toBe('ready');
		expect(report.scope.inScopeSlipCount).toBe(1);
		const slipSelect = sqlCalls.find((sql) => sql.includes('payroll_slips'));
		expect(slipSelect).toBeDefined();
		expect(slipSelect).toContain('LEFT JOIN payroll_slip_provenance');
		expect(slipSelect).toContain(
			"JSON_UNQUOTE(JSON_EXTRACT(pp.payload, '$.companyKey'))"
		);
		expect(slipSelect).toContain('e.company_name =');
	});

	it('blocks legacy rows with no frozen companyKey as unproven', async () => {
		mocks.mockReadProvenance.mockResolvedValue(
			provenanceFixture({ companyKey: null })
		);
		const { connection } = fakeConnection(readyResponses());
		const report = await loadStatutoryExportReport(connection, QUERY);

		expect(report.scope.inScopeSlipCount).toBe(0);
		expect(report.scope.excludedSlips).toEqual([
			expect.objectContaining({
				slipId: 501,
				reason: 'company_slip_mismatch',
			}),
		]);
		const ecr = formatEntry(report, 'ecr');
		expect(ecr.status).toBe('blocked');
		expect(
			ecr.blockers.some(
				(b) =>
					b.code === 'company_slip_mismatch' &&
					b.message.includes('no frozen companyKey')
			)
		).toBe(true);
	});

	it('does not block month formats on other months quarter proof failures', async () => {
		mocks.mockReadProvenance.mockImplementation(
			async (_connection: unknown, slipId: number) =>
				slipId === 502
					? provenanceFixture({ companyKey: 'Other Company Pvt Ltd' })
					: provenanceFixture()
		);
		const quarterSlip = slipRow({
			slip_id: 502,
			employee_id: 43,
			employee_code: 'EMP002',
			slip_month: '2026-05-01',
			payment_date: '2026-05-31',
			pan: 'FGHIJ5678K',
		});
		const { connection } = fakeConnection([
			selectRows([companyRow()]),
			selectRows([{ status: 'finalized' }]),
			selectRows([slipRow()]),
			selectRows([
				{ year: 2026, month: 4, status: 'finalized' },
				{ year: 2026, month: 5, status: 'finalized' },
				{ year: 2026, month: 6, status: 'finalized' },
			]),
			selectRows([quarterSlip]),
		]);
		const report = await loadStatutoryExportReport(connection, QUERY);

		expect(formatEntry(report, 'ecr').status).toBe('ready');
		expect(formatEntry(report, 'esic-register').status).toBe('ready');
		const tds = formatEntry(report, 'tds-review-json');
		expect(tds.status).toBe('blocked');
		expect(
			tds.blockers.some(
				(b) => b.code === 'company_slip_mismatch' && b.slipId === 502
			)
		).toBe(true);
	});

	it('skips quarter and fiscal-year queries for month-only downloads', async () => {
		const { connection, sqlCalls } = fakeConnection(readyResponses());
		const result = await buildStatutoryExportFile(connection, {
			...QUERY,
			format: 'ecr',
		});

		expect(result.kind).toBe('ready');
		// companies + month run + month slips only; no quarter runs/slips.
		expect(sqlCalls).toHaveLength(3);
	});

	it('blocks soft-deleted identity as named missing evidence, never partial', async () => {
		const { connection } = fakeConnection(
			readyResponses({
				employee_code: null,
				first_name: null,
				last_name: null,
			})
		);
		const report = await loadStatutoryExportReport(connection, QUERY);

		expect(report.scope.inScopeSlipCount).toBe(0);
		expect(report.scope.excludedSlips).toEqual([
			expect.objectContaining({
				slipId: 501,
				reason: 'employee_identity_missing',
			}),
		]);
		for (const format of ['ecr', 'esic-register', 'lwf-register']) {
			const entry = formatEntry(report, format);
			expect(entry.status, format).toBe('blocked');
			expect(
				entry.blockers.some((b) => b.code === 'employee_identity_missing'),
				format
			).toBe(true);
		}
	});
});
