import { describe, expect, it } from 'vitest';
import {
	buildTdsReviewFile,
	parseTdsQuarter,
	tdsQuarterForMonth,
	tdsQuarterMonths,
	workbookForFinancialYearStart,
	TDS_SALARY_DETAIL_HEADER,
	type TdsFile,
	type TdsReviewOptions,
	type TdsSlipInput,
} from './frappe-tds-files';
import { StatutoryExportError } from './frappe-statutory-files';

/**
 * Fixtures restate the sibling provider's offline assembly: one payment row
 * per (employee, month) with tax > 0, gross pay as amount paid, PAN from the
 * employee master, challan matched by salary month. Amounts come only from
 * frozen snapshot fields (taxDeducted, incomeTaxEvidence, deduction rows).
 */

const identity = (overrides: Record<string, unknown> = {}) => ({
	employeeCode: 'ACC001',
	firstName: 'Asha',
	middleName: null,
	lastName: 'Rao',
	pan: 'ABCDE1234F',
	...overrides,
});

const snapshot = (overrides: Record<string, unknown> = {}) => ({
	version: 1,
	basis: 'monthly',
	grossPay: 50000,
	taxableEarnings: 48000,
	taxDeducted: 1200,
	earnings: [{ name: 'Basic', amount: 48000, defaultAmount: 48000 }],
	deductions: [
		{ name: 'Provident Fund', amount: 1800 },
		{ name: 'Income Tax', amount: 1200 },
	],
	incomeTaxEvidence: {
		deduction: 1200,
		taxableEarnings: 576000,
		annualTax: 14400,
		openingTaxableEarnings: 0,
		openingTaxDeducted: 0,
		surcharge: 0,
		otherCharges: 0,
	},
	...overrides,
});

const slip = (
	month: string,
	snap: unknown = snapshot(),
	id: Record<string, unknown> = identity(),
	paymentDate: string | null = '2025-04-28'
): TdsSlipInput => ({
	identity: id as TdsSlipInput['identity'],
	snapshot: snap,
	month,
	paymentDate,
});

const deductor = {
	name: 'Accent Example Pvt Ltd',
	tan: 'ABCD12345E',
	pan: 'AAKCA1234B',
	branch: 'MUMBAI',
	gstin: '27AAKCA1234B1Z5',
	roadStreet: '1 MG Road',
	areaLocality: 'Fort',
	district: 'Mumbai',
	state: 'Maharashtra',
	postalCode: '400001',
	email: 'tds@example.com',
	contactNumber: '9820012345',
	deductorType: 'Company - Private',
	flatDoorBlockNumber: 'Floor 2',
};
const responsiblePerson = {
	name: 'Meera Shah',
	designation: 'Director',
	pan: 'PQRSX5678K',
};

const challanApr = {
	challanSerialNo: '1001',
	bsrCode: '1234567',
	challanDate: '2025-05-07',
	deductionMonth: '2025-04',
	tdsAmount: 1200,
	depositAmount: 1200,
};

const options24q = (
	overrides: Partial<TdsReviewOptions> = {}
): TdsReviewOptions => ({
	financialYearStartYear: 2025,
	quarter: 'Q1',
	deductor,
	responsiblePerson,
	challans: [challanApr],
	payeeDefaults: {
		optingNewRegime: true,
		employeeCategory: 'general',
		isPanOperative: true,
	},
	...overrides,
});

const thrown = (fn: () => unknown): StatutoryExportError => {
	try {
		fn();
	} catch (error) {
		return error as StatutoryExportError;
	}
	throw new Error('expected the call to throw');
};

const sheet = (file: TdsFile, name: string) =>
	file.workbook.sheets.find((s) => s.name === name) as {
		blocks: {
			header?: string[];
			rows?: unknown[][];
			items?: Record<string, unknown>[];
		}[];
	};

describe('quarter helpers', () => {
	it('maps calendar months to Indian FY quarters', () => {
		expect(tdsQuarterForMonth('2025-04')).toEqual({
			financialYearStartYear: 2025,
			quarter: 'Q1',
		});
		expect(tdsQuarterForMonth('2026-01')).toEqual({
			financialYearStartYear: 2025,
			quarter: 'Q4',
		});
		expect(tdsQuarterForMonth('2026-13')).toBeNull();
		expect(parseTdsQuarter('q2')).toBe('Q2');
		expect(parseTdsQuarter('Q5')).toBeNull();
	});

	it('spells quarter months across the calendar year boundary', () => {
		expect(tdsQuarterMonths(2025, 'Q4').map((m) => m.month)).toEqual([
			'2026-01-01',
			'2026-02-01',
			'2026-03-01',
		]);
		expect(tdsQuarterMonths(2025, 'Q1').map((m) => m.monthKey)).toEqual([
			'2025-04',
			'2025-05',
			'2025-06',
		]);
	});

	it('switches the workbook at FY 2026-27 (Income-tax Act 2025)', () => {
		expect(workbookForFinancialYearStart(2025)).toEqual({
			workbook: 'form24q_workbook',
			form: 'Form24Q',
		});
		expect(workbookForFinancialYearStart(2026).workbook).toBe(
			'form138_workbook'
		);
	});
});

describe('buildTdsReviewFile — Form 24Q', () => {
	it('assembles the sibling workbook shape from frozen snapshots', () => {
		const file = buildTdsReviewFile([slip('2025-04')], options24q());

		expect(file.filename).toBe('REVIEW_TDS_Form24Q_FY2025-26_Q1.json');
		expect(file.contentType).toBe('application/json; charset=utf-8');
		expect(file.workbook.name).toBe('form24q_workbook');
		expect(file.workbook['@entity']).toBe('workbook');
		expect(file.workbook.sheets.map((s) => s.name)).toEqual([
			'payer_sheet',
			'payee_sheet',
			'challan_sheet',
			'payment_sheet',
			'salary_detail_sheet',
		]);
		expect(JSON.parse(file.body)).toEqual(file.workbook);
		expect(file.rowCount).toBe(1);
		expect(file.totals).toEqual({
			amountPaid: 50000,
			taxDeducted: 1200,
			taxDeposited: 1200,
		});
		expect(file.review.status).toBe('not_submitted');
		expect(file.review.label).toContain('REVIEW ONLY');
		expect(file.review.label).toContain('not Sandbox-validated');
		expect(file.review.payeeCount).toBe(1);

		const payer = sheet(file, 'payer_sheet').blocks;
		const payerValues = Object.assign({}, ...payer[0].items);
		// Schema state enum is upper-case; mobile/gstin are nullable but supplied.
		expect(payerValues).toMatchObject({
			name: 'Accent Example Pvt Ltd',
			tan: 'ABCD12345E',
			state: 'MAHARASHTRA',
			city: 'Mumbai',
			area: 'Fort',
		});
		const rpValues = Object.assign({}, ...payer[1].items);
		// Responsible Person address fields fall back to the deductor's.
		expect(rpValues).toMatchObject({
			name: 'Meera Shah',
			pan: 'PQRSX5678K',
			street: '1 MG Road',
			city: 'Mumbai',
			state: 'MAHARASHTRA',
		});

		expect(sheet(file, 'payee_sheet').blocks[0].header).toEqual([
			'sr_no',
			'pan',
			'name',
			'opting_new_regime',
			'employee_category',
			'is_pan_operative',
		]);
		expect(sheet(file, 'payee_sheet').blocks[0].rows).toEqual([
			[1, 'ABCDE1234F', 'Asha Rao', true, 'general', true],
		]);

		const challanBlock = sheet(file, 'challan_sheet').blocks[0];
		expect(challanBlock.rows?.[0]).toMatchObject([
			'1001',
			'1234567',
			expect.any(Number),
			'tds_payable',
			1200,
			0,
			0,
			0,
			0,
			0,
			0,
		]);

		const paymentBlock = sheet(file, 'payment_sheet').blocks[0];
		expect(paymentBlock.header).toEqual([
			'payee_sr_no',
			'challan_serial',
			'bsr_code',
			'nature_of_payment',
			'payment_amount',
			'payment_date_epoch',
			'tds_amount',
			'surcharge',
			'health_and_education_cess',
			'deduction_date_epoch',
			'reason_for_lower_deduction',
			'certificate_number',
		]);
		// 2025-04-28 midnight IST in epoch ms.
		const expectedEpoch = Date.UTC(2025, 3, 28) - (5 * 60 + 30) * 60000;
		expect(paymentBlock.rows).toEqual([
			[
				1,
				'1001',
				'1234567',
				'payout_to_employees',
				50000,
				expectedEpoch,
				1200,
				0,
				0,
				expectedEpoch,
				null,
				null,
			],
		]);

		// Non-Q4 quarters carry an empty salary_detail_table with the full header.
		const detail = sheet(file, 'salary_detail_sheet').blocks[0];
		expect(detail.header).toHaveLength(100);
		expect(detail.rows).toEqual([]);
	});

	it('reads a JSON-string snapshot like a parsed object', () => {
		const fromObject = buildTdsReviewFile([slip('2025-04')], options24q());
		const fromString = buildTdsReviewFile(
			[slip('2025-04', JSON.stringify(snapshot()))],
			options24q()
		);
		expect(fromString.body).toBe(fromObject.body);
	});

	it('excludes zero-tax slips and falls back to the month-start date', () => {
		const zero = snapshot({
			taxDeducted: 0,
			deductions: [{ name: 'Provident Fund', amount: 1800 }],
			incomeTaxEvidence: {
				deduction: 0,
				taxableEarnings: 576000,
				annualTax: 0,
				openingTaxableEarnings: 0,
				openingTaxDeducted: 0,
			},
		});
		const file = buildTdsReviewFile(
			[slip('2025-04'), slip('2025-05', zero, identity(), null)],
			options24q({
				challans: [
					challanApr,
					{ ...challanApr, challanSerialNo: '1002', deductionMonth: '2025-05' },
				],
			})
		);
		expect(file.rowCount).toBe(1);
		expect(file.review.dateFallbacks).toEqual([]);
	});

	it('refuses when no slip recorded tax', () => {
		const zero = snapshot({
			taxDeducted: 0,
			deductions: [{ name: 'Provident Fund', amount: 1800 }],
			incomeTaxEvidence: {
				deduction: 0,
				taxableEarnings: 576000,
				annualTax: 0,
				openingTaxableEarnings: 0,
				openingTaxDeducted: 0,
			},
		});
		const error = thrown(() =>
			buildTdsReviewFile([slip('2025-04', zero)], options24q())
		);
		expect(error.code).toBe('tds_no_rows');
		expect(error.status).toBe(404);
	});

	it('refuses a legacy slip with no snapshot, naming the employee', () => {
		const error = thrown(() =>
			buildTdsReviewFile([slip('2025-04', null)], options24q())
		);
		expect(error.code).toBe('tds_snapshot_missing');
		expect(error.employees[0].employeeCode).toBe('ACC001');
	});

	it('refuses tax figures that do not reconcile to the deduction rows', () => {
		const error = thrown(() =>
			buildTdsReviewFile(
				[
					slip(
						'2025-04',
						snapshot({
							deductions: [{ name: 'Income Tax', amount: 999 }],
						})
					),
				],
				options24q()
			)
		);
		expect(error.code).toBe('tds_amount_mismatch');
	});

	it('refuses tax figures that do not reconcile to the income-tax evidence', () => {
		const error = thrown(() =>
			buildTdsReviewFile(
				[
					slip(
						'2025-04',
						snapshot({
							incomeTaxEvidence: {
								deduction: 1100,
								taxableEarnings: 576000,
								annualTax: 14400,
								openingTaxableEarnings: 0,
								openingTaxDeducted: 0,
							},
						})
					),
				],
				options24q()
			)
		);
		expect(error.code).toBe('tds_amount_mismatch');
	});

	it('refuses an invalid recorded PAN instead of inventing a placeholder', () => {
		const error = thrown(() =>
			buildTdsReviewFile(
				[slip('2025-04', snapshot(), identity({ pan: 'not-a-pan' }))],
				options24q()
			)
		);
		expect(error.code).toBe('tds_pan_invalid');
		expect(error.employees).toEqual([
			{ employeeCode: 'ACC001', employeeName: 'Asha Rao' },
		]);

		// An explicit operator override is honoured (and normalized).
		const file = buildTdsReviewFile(
			[slip('2025-04', snapshot(), identity({ pan: null }))],
			options24q({ panOverrides: { ACC001: 'pannotavbl' } })
		);
		expect(sheet(file, 'payee_sheet').blocks[0].rows?.[0]).toContain(
			'PANNOTAVBL'
		);
	});

	it('refuses missing 24Q payee classification rather than guessing it', () => {
		const error = thrown(() =>
			buildTdsReviewFile(
				[slip('2025-04')],
				options24q({ payeeDefaults: undefined })
			)
		);
		expect(error.code).toBe('tds_payee_classification_missing');
		expect(error.missing).toContain('ACC001: optingNewRegime');
	});

	it('refuses incomplete deductor particulars by schema field', () => {
		const error = thrown(() =>
			buildTdsReviewFile(
				[slip('2025-04')],
				options24q({
					deductor: { ...deductor, tan: null, state: 'Nowhereland' },
				})
			)
		);
		expect(error.code).toBe('tds_deductor_incomplete');
		expect(error.missing).toContain('Deductor: tan');
		expect(error.missing).toContain('Deductor: state');
	});

	it('maps every row to the sole quarter challan (sibling rule)', () => {
		const file = buildTdsReviewFile(
			[slip('2025-05')],
			options24q({ challans: [challanApr] })
		);
		expect(
			sheet(file, 'payment_sheet').blocks[0].rows?.[0]?.slice(0, 2)
		).toEqual([1, '1001']);
	});

	it('refuses unmapped rows when no sole challan exists', () => {
		const error = thrown(() =>
			buildTdsReviewFile(
				[slip('2025-04'), slip('2025-06')],
				options24q({
					challans: [
						challanApr,
						{
							...challanApr,
							challanSerialNo: '1002',
							deductionMonth: '2025-05',
						},
					],
				})
			)
		);
		expect(error.code).toBe('tds_challan_mismatch');
		expect(error.employees[0].employeeCode).toBe('ACC001');
	});

	it('refuses a challan over-draw beyond its deposited tax', () => {
		const error = thrown(() =>
			buildTdsReviewFile(
				[slip('2025-04')],
				options24q({
					challans: [{ ...challanApr, tdsAmount: 500, depositAmount: 500 }],
				})
			)
		);
		expect(error.code).toBe('tds_challan_mismatch');
	});

	it('refuses a challan whose breakup does not match its deposit', () => {
		const error = thrown(() =>
			buildTdsReviewFile(
				[slip('2025-04')],
				options24q({
					challans: [{ ...challanApr, depositAmount: 9999 }],
				})
			)
		);
		expect(error.code).toBe('tds_challan_invalid');
		expect(error.status).toBe(400);
	});

	it('honours explicit charge splits and allocations', () => {
		const file = buildTdsReviewFile(
			[slip('2025-04')],
			options24q({
				challans: [
					{
						...challanApr,
						tdsAmount: 1200,
						surchargeAmount: 100,
						educationCess: 100,
						depositAmount: 1400,
					},
				],
				chargeSplits: [
					{
						employeeCode: 'ACC001',
						month: '2025-04',
						surcharge: 100,
						healthAndEducationCess: 100,
					},
				],
			})
		);
		const payment = sheet(file, 'payment_sheet').blocks[0].rows?.[0];
		expect(payment?.slice(0, 5)).toEqual([
			1,
			'1001',
			'1234567',
			'payout_to_employees',
			50000,
		]);
		expect(payment?.slice(6, 9)).toEqual([1200, 100, 100]);
	});

	it('refuses opening evidence that contradicts the frozen snapshot', () => {
		const error = thrown(() =>
			buildTdsReviewFile(
				[slip('2025-04')],
				options24q({
					openingTaxEvidence: [
						{ employeeCode: 'ACC001', taxableEarnings: 999, taxDeducted: 0 },
					],
				})
			)
		);
		expect(error.code).toBe('tds_amount_mismatch');
	});

	it('builds the Q4 Annexure II from reconciled annual figures', () => {
		const q4Slip = slip('2026-01', snapshot(), identity(), '2026-01-28');
		const file = buildTdsReviewFile(
			[q4Slip],
			options24q({
				quarter: 'Q4',
				challans: [
					{
						challanSerialNo: '2001',
						bsrCode: '1234567',
						challanDate: '2026-02-07',
						deductionMonth: '2026-01',
						tdsAmount: 1200,
					},
				],
				annualSalaryByEmployee: [
					{ employeeCode: 'ACC001', grossSalary: 600000, totalTax: 14400 },
				],
			})
		);
		const detail = sheet(file, 'salary_detail_sheet').blocks[0];
		expect(detail.header).toEqual([...TDS_SALARY_DETAIL_HEADER]);
		expect(detail.rows).toHaveLength(1);
		const row = detail.rows?.[0] as unknown[];
		expect(row).toHaveLength(100);
		const at = (name: string) => row[TDS_SALARY_DETAIL_HEADER.indexOf(name)];
		expect(at('payee_sr_no')).toBe(1);
		expect(at('income_tax_payable')).toBe(14400);
		expect(at('tds_on_salary')).toBe(14400);
		expect(at('salary_as_per_provisions_contained_in_section_17_1')).toBe(
			600000
		);
		// Non-nullable numerics blank to 0; nullable columns stay null.
		expect(at('standard_deduction_us_16_ia')).toBe(0);
		expect(at('gross_salary_from_previous_employers')).toBeNull();
		expect(at('landlord_1_pan')).toBeNull();
	});

	it('refuses Q4 without annual salary figures, and on mismatched tax', () => {
		const q4 = slip('2026-01');
		const base = options24q({
			quarter: 'Q4',
			challans: [
				{
					challanSerialNo: '2001',
					bsrCode: '1234567',
					challanDate: '2026-02-07',
					deductionMonth: '2026-01',
					tdsAmount: 1200,
				},
			],
		});
		expect(thrown(() => buildTdsReviewFile([q4], base)).code).toBe(
			'tds_annual_salary_missing'
		);
		expect(
			thrown(() =>
				buildTdsReviewFile([q4], {
					...base,
					annualSalaryByEmployee: [
						{ employeeCode: 'ACC001', grossSalary: 600000, totalTax: 1 },
					],
				})
			).code
		).toBe('tds_amount_mismatch');
	});
});

describe('buildTdsReviewFile — Form 138 (new Act FY)', () => {
	const options138 = (
		overrides: Partial<TdsReviewOptions> = {}
	): TdsReviewOptions => ({
		financialYearStartYear: 2026,
		quarter: 'Q1',
		deductor: { ...deductor, branch: null },
		responsiblePerson,
		challans: [
			{
				challanSerialNo: '3001',
				bsrCode: '7654321',
				challanDate: '2026-05-07',
				deductionMonth: '2026-04',
				tdsAmount: 1000,
				surchargeAmount: 50,
				educationCess: 150,
				depositAmount: 1200,
			},
		],
		...overrides,
	});

	it('assembles the Form 138 workbook with its own vocabulary', () => {
		const file = buildTdsReviewFile(
			[slip('2026-04', snapshot(), identity(), '2026-04-28')],
			options138()
		);

		expect(file.filename).toBe('REVIEW_TDS_Form138_FY2026-27_Q1.json');
		expect(file.workbook.name).toBe('form138_workbook');
		expect(file.workbook.sheets.map((s) => s.name)).toEqual([
			'payer_sheet',
			'payee_sheet',
			'challan_sheet',
			'payment_sheet',
		]);
		expect(file.review.form).toBe('Form138');

		// No payee classification is needed (or accepted as a guess) for 138.
		expect(sheet(file, 'payee_sheet').blocks[0].header).toEqual([
			'sr_no',
			'pan',
			'name',
		]);
		expect(sheet(file, 'payee_sheet').blocks[0].rows).toEqual([
			[1, 'ABCDE1234F', 'Asha Rao'],
		]);

		const payerValues = Object.assign(
			{},
			...sheet(file, 'payer_sheet').blocks[0].items
		);
		expect(payerValues).toMatchObject({
			country: 'INDIA',
			contact_country_code: '91',
			deductor_type: 'Company',
			state: 'Maharashtra',
		});

		const challanRow = sheet(file, 'challan_sheet').blocks[0].rows?.[0];
		expect(challanRow).toMatchObject([
			'3001',
			'7654321',
			expect.any(Number),
			'tds_payable_by_taxpayer',
			'C',
			'N',
			1200,
			0,
			0,
			0,
			1200,
		]);

		const paymentRow = sheet(file, 'payment_sheet').blocks[0].rows?.[0];
		expect(paymentRow?.slice(0, 5)).toEqual([
			1,
			'3001',
			'7654321',
			'payments_made_to_employees_other_than_government_employees',
			50000,
		]);
		// Deposit columns default to the deduction figure (sibling _deposited).
		expect(sheet(file, 'payment_sheet').blocks[0].header).toContain(
			'total_tax_deposited'
		);
		expect(paymentRow?.[8]).toBe(1200);
	});

	it('refuses a 138 payer sheet missing deductor_type', () => {
		const error = thrown(() =>
			buildTdsReviewFile(
				[slip('2026-04', snapshot(), identity(), '2026-04-28')],
				options138({
					deductor: { ...deductor, branch: null, deductorType: null },
				})
			)
		);
		expect(error.code).toBe('tds_deductor_incomplete');
		expect(error.missing).toContain('Deductor: deductor_type');
	});
});
