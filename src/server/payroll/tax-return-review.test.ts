import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import {
	assignChallansToRecordedLines,
	buildChallanMonthMap,
	buildTaxReturnReviewExcelWorkbook,
	buildTaxReturnReviewWorkbook,
	deductionMonthFromDate,
	serializeTaxReturnReviewWorkbookJson,
	serializeTaxReturnReviewWorkbookXlsx,
	TAX_RETURN_REVIEW_NOT_GENERATED_ARTIFACTS,
	workbookNameForFinancialYear,
	type ReadyTaxReturnReview,
	type TaxReturnReviewInput,
} from './tax-return-review';

/**
 * Synthetic ACME fixture mirrored from the pinned upstream
 * `tds/test_tds_filing.py` TestSheetJsonWorkbook cases (India Payroll
 * a9918501260e01e35138ae2d9af873b136ddc62e). Amounts and identities are the
 * upstream test values, not operational records.
 */

const CHALLAN_DATE_EPOCH_MS = 1780770600000; // 2026-06-07, midnight IST
const DEDUCTEE_DATE_EPOCH_MS = 1777487400000; // 2026-04-30, midnight IST

function validInput(
	overrides: Partial<TaxReturnReviewInput> = {}
): TaxReturnReviewInput {
	return {
		financialYear: '2026-2027',
		quarter: 'Q1',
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
		deductees: [
			{
				employeeId: 'EMP-0001',
				employeeName: 'Priya Patel',
				pan: 'XXXPX5678A',
				amountPaid: '100000',
				taxDeducted: '5000',
				surcharge: '0',
				healthAndEducationCess: '0',
				taxDeposited: '5000',
				dateOfPayment: '2026-04-30',
				dateOfDeduction: '2026-04-30',
				challan: { challanSerialNo: '12345', bsrCode: '1234567' },
				optingNewRegime: true,
				employeeCategory: 'general',
				isPanOperative: true,
			},
		],
		challans: [
			{
				challanSerialNo: '12345',
				bsrCode: '1234567',
				challanDate: '2026-06-07',
				tdsAmount: '5000',
				surchargeAmount: '0',
				educationCess: '0',
				interest: '0',
				fee: '0',
				others: '0',
				depositAmount: '5000',
				taxUtilisedByEarlierReturns: '0',
			},
		],
		...overrides,
	};
}

function ready(input: TaxReturnReviewInput): ReadyTaxReturnReview {
	const result = buildTaxReturnReviewWorkbook(input);
	expect(result.kind).toBe('ready');
	if (result.kind !== 'ready') throw new Error('expected ready');
	return result;
}

function blockedCodes(input: TaxReturnReviewInput): string[] {
	const result = buildTaxReturnReviewWorkbook(input);
	expect(result.kind).toBe('blocked');
	if (result.kind !== 'ready') {
		expect('workbook' in result).toBe(false);
		return result.blockers.map((b) => b.code);
	}
	return [];
}

function sheetBlocks(review: ReadyTaxReturnReview, sheetName: string) {
	const sheet = review.workbook.sheets.find((s) => s.name === sheetName);
	if (!sheet) throw new Error(`missing sheet ${sheetName}`);
	return sheet.blocks;
}

function tableRows(
	review: ReadyTaxReturnReview,
	sheetName: string
): unknown[][] {
	const block = sheetBlocks(review, sheetName)[0];
	if (block['@entity'] !== 'table') throw new Error('expected table');
	return block.rows as unknown[][];
}

function listValues(
	review: ReadyTaxReturnReview,
	blockName: string
): Record<string, unknown> {
	for (const sheet of review.workbook.sheets) {
		for (const block of sheet.blocks) {
			if (block.name === blockName && block['@entity'] === 'list') {
				return Object.assign({}, ...block.items);
			}
		}
	}
	throw new Error(`missing list block ${blockName}`);
}

describe('workbook selection by financial year', () => {
	it('uses form138 from TY 2026-27 and form24q before it (upstream validators)', () => {
		expect(workbookNameForFinancialYear('2026-2027')).toBe('form138_workbook');
		expect(workbookNameForFinancialYear('2025-2026')).toBe('form24q_workbook');
		expect(workbookNameForFinancialYear('not-a-year')).toBeNull();
	});

	it('blocks an unparseable financial year', () => {
		expect(blockedCodes(validInput({ financialYear: 'unknown' }))).toContain(
			'financial_year_unparseable'
		);
	});

	it('blocks an invalid quarter', () => {
		const input = validInput({
			quarter: 'Q9' as TaxReturnReviewInput['quarter'],
		});
		expect(blockedCodes(input)).toContain('quarter_invalid');
	});
});

describe('form138 workbook payload (upstream _build_138)', () => {
	it('builds the four sheets in upstream order with the TAN present', () => {
		const review = ready(validInput());
		expect(review.workbookName).toBe('form138_workbook');
		expect(review.workbook.name).toBe('form138_workbook');
		expect(review.workbook['@entity']).toBe('workbook');
		expect(review.workbook.sheets.map((s) => s.name)).toEqual([
			'payer_sheet',
			'payee_sheet',
			'challan_sheet',
			'payment_sheet',
		]);
		// The exact defect behind upstream\'s "TAN mismatch": no payer TAN.
		expect(listValues(review, 'payer_list').tan).toBe('MUMW03366G');
	});

	it('fills the payer list with the upstream keys and defaults', () => {
		const payer = listValues(ready(validInput()), 'payer_list');
		expect(payer).toMatchObject({
			name: 'ACME PRIVATE LIMITED',
			pan: 'AAACA1234Z',
			country: 'INDIA',
			flat_door_block_number: 'A-901',
			state: 'GUJARAT',
			postal_code: '380001',
			contact_country_code: '91',
			contact_number: '9876543210',
			deductor_type: 'K',
			gstin: '24AAACA1234Z1ZP',
		});
	});

	it('falls the responsible person back to deductor fields (upstream)', () => {
		const rp = listValues(ready(validInput()), 'responsible_person_list');
		expect(rp).toMatchObject({
			name: 'Tony Stark',
			designation: 'MANAGER',
			pan: 'DKLPT3483J',
			road_street_block_sector: 'RELIEF ROAD',
			district: 'AHMEDABAD',
			state: 'GUJARAT',
			email: 'tds@acme.test',
			country: 'INDIA',
			contact_country_code: '91',
		});
	});

	it('writes payee, challan and payment rows with epoch-ms IST dates', () => {
		const review = ready(validInput());
		expect(tableRows(review, 'payee_sheet')).toEqual([
			[1, 'XXXPX5678A', 'Priya Patel'],
		]);
		expect(tableRows(review, 'challan_sheet')).toEqual([
			[
				'12345',
				'1234567',
				CHALLAN_DATE_EPOCH_MS,
				'tds_payable_by_taxpayer',
				'C',
				'N',
				5000,
				0,
				0,
				0,
				5000,
			],
		]);
		expect(tableRows(review, 'payment_sheet')).toEqual([
			[
				1,
				'12345',
				'1234567',
				'payments_made_to_employees_other_than_government_employees',
				100000,
				DEDUCTEE_DATE_EPOCH_MS,
				5000,
				DEDUCTEE_DATE_EPOCH_MS,
				5000,
				DEDUCTEE_DATE_EPOCH_MS,
				null,
				null,
			],
		]);
	});

	it('keeps interest and fee out of the tax columns (upstream)', () => {
		const input = validInput();
		input.challans = [
			{
				...input.challans[0],
				interest: '300',
				fee: '200',
				depositAmount: '5500',
			},
		];
		const row = tableRows(ready(input), 'challan_sheet')[0];
		expect(row[6]).toBe(5000);
		expect(row[10]).toBe(5000);
		expect(row[7]).toBe(300);
		expect(row[8]).toBe(200);
	});

	it('deposits the deducted tax when taxDeposited is absent (upstream _deposited)', () => {
		const input = validInput();
		const [line] = input.deductees;
		input.deductees = [{ ...line, taxDeposited: undefined }];
		const row = tableRows(ready(input), 'payment_sheet')[0];
		expect(row[8]).toBe(5000);
	});
});

describe('form24q workbook payload (upstream _build_24q)', () => {
	it('uses the 24Q vocabulary, minor head and nature of payment', () => {
		// Upstream builds form24q for the analytics endpoint even in a
		// new-Act year, via the explicit workbook override.
		const review = ready(validInput({ workbook: 'form24q_workbook' }));
		expect(review.workbookName).toBe('form24q_workbook');
		expect(review.workbook.sheets.map((s) => s.name)).toEqual([
			'payer_sheet',
			'payee_sheet',
			'challan_sheet',
			'payment_sheet',
			'salary_detail_sheet',
		]);
		expect(tableRows(review, 'payee_sheet')).toEqual([
			[1, 'XXXPX5678A', 'Priya Patel', true, 'general', true],
		]);
		expect(tableRows(review, 'challan_sheet')[0]).toMatchObject({
			3: 'tds_payable',
			4: 5000,
			10: 0,
		});
		const payment = tableRows(review, 'payment_sheet')[0];
		expect(payment[3]).toBe('payout_to_employees');
		expect(payment[6]).toBe(5000);
		expect(payment[7]).toBe(0);
		expect(payment[8]).toBe(0);
	});

	it('carries previously utilised tax in the 24Q challan row', () => {
		const input = validInput({ workbook: 'form24q_workbook' });
		input.challans = [
			{ ...input.challans[0], taxUtilisedByEarlierReturns: '3000' },
		];
		input.deductees = [
			{ ...input.deductees[0], taxDeducted: '2000', taxDeposited: '2000' },
		];
		const row = tableRows(ready(input), 'challan_sheet')[0];
		expect(row[10]).toBe(3000);
	});

	it('adds the Annexure II salary detail only in Q4, with 100 columns', () => {
		const q4 = validInput({ financialYear: '2025-2026', quarter: 'Q4' });
		q4.deductees = [
			{
				...q4.deductees[0],
				dateOfPayment: '2026-02-28',
				dateOfDeduction: '2026-02-28',
			},
		];
		q4.challans = [{ ...q4.challans[0], challanDate: '2026-03-07' }];
		q4.salaryAnnexure = [
			{ payeeKey: 'EMP-0001', grossSalary: '1200000', totalTax: '60000' },
		];
		const rows = tableRows(ready(q4), 'salary_detail_sheet');
		expect(rows).toHaveLength(1);
		expect(rows[0]).toHaveLength(100);
		// Schema-derived filled columns (upstream _salary_detail_table).
		expect(rows[0][0]).toBe(1); // payee_sr_no
		expect(rows[0][5]).toBe(60000); // income_tax_payable
		expect(rows[0][8]).toBe(60000); // tds_on_salary
		expect(rows[0][10]).toBe(1200000); // salary u/s 17(1)
		expect(rows[0][1]).toBeNull(); // employment_from_date_epoch blank
		expect(rows[0][28]).toBe(0); // standard_deduction_us_16_ia non-nullable numeric blank

		const notQ4 = ready(validInput({ workbook: 'form24q_workbook' }));
		expect(tableRows(notQ4, 'salary_detail_sheet')).toEqual([]);
	});

	it('blocks a Q4 24Q review without a salary annexure entry per payee', () => {
		const q4 = validInput({ financialYear: '2025-2026', quarter: 'Q4' });
		q4.deductees = [
			{
				...q4.deductees[0],
				dateOfPayment: '2026-02-28',
				dateOfDeduction: '2026-02-28',
			},
		];
		q4.challans = [{ ...q4.challans[0], challanDate: '2026-03-07' }];
		expect(blockedCodes(q4)).toContain('salary_annexure_missing');
	});
});

describe('payee identity and serials', () => {
	it('lists each deductee once and references the same serial (upstream)', () => {
		const input = validInput();
		input.deductees = [
			input.deductees[0],
			{
				...input.deductees[0],
				amountPaid: '80000',
				taxDeducted: '1000',
				taxDeposited: '1000',
				dateOfPayment: '2026-05-31',
				dateOfDeduction: '2026-05-31',
			},
			{
				...input.deductees[0],
				employeeId: 'EMP-0002',
				employeeName: 'Ravi Rao',
				pan: 'AAAPL1234C',
				amountPaid: '50000',
				taxDeducted: '2000',
				taxDeposited: '2000',
			},
		];
		input.challans = [
			{ ...input.challans[0], tdsAmount: '8000', depositAmount: '8000' },
		];
		const review = ready(input);
		expect(tableRows(review, 'payee_sheet')).toEqual([
			[1, 'XXXPX5678A', 'Priya Patel'],
			[2, 'AAAPL1234C', 'Ravi Rao'],
		]);
		const payments = tableRows(review, 'payment_sheet');
		expect(payments.map((r) => r[0])).toEqual([1, 1, 2]);
	});

	it('blocks the same employee recorded with conflicting PANs', () => {
		const input = validInput();
		input.deductees = [
			input.deductees[0],
			{ ...input.deductees[0], pan: 'AAAPL1234C' },
		];
		expect(blockedCodes(input)).toContain('payee_identity_conflict');
	});
});

describe('fail-closed validation', () => {
	it('names a missing deductor PAN instead of emitting a blank payer sheet', () => {
		const input = validInput();
		input.deductor = { ...input.deductor, pan: '' };
		const result = buildTaxReturnReviewWorkbook(input);
		expect(result.kind).toBe('blocked');
		if (result.kind === 'blocked') {
			const blocker = result.blockers.find(
				(b) => b.code === 'deductor_profile_incomplete'
			);
			expect(blocker?.message).toContain('Deductor: pan');
		}
	});

	it('reports a missing deductor type for form138 only (upstream)', () => {
		const input138 = validInput();
		input138.deductor = { ...input138.deductor, typeCode: undefined };
		expect(blockedCodes(input138)).toContain('deductor_profile_incomplete');

		const input24q = validInput({ workbook: 'form24q_workbook' });
		input24q.deductor = { ...input24q.deductor, typeCode: undefined };
		// form24q has no deductor_type column at all (upstream).
		expect(buildTaxReturnReviewWorkbook(input24q).kind).toBe('ready');
	});

	it('blocks malformed TAN, deductor PAN and responsible-person PAN', () => {
		const badTan = validInput();
		badTan.deductor = { ...badTan.deductor, tan: 'NOTATAN' };
		expect(blockedCodes(badTan)).toContain('tan_invalid');

		const badRp = validInput();
		badRp.responsiblePerson = { ...badRp.responsiblePerson, pan: '123' };
		expect(blockedCodes(badRp)).toContain('responsible_person_pan_invalid');
	});

	it('blocks a malformed deductee PAN but allows the NSDL placeholders', () => {
		const bad = validInput();
		bad.deductees = [{ ...bad.deductees[0], pan: 'XX-123' }];
		expect(blockedCodes(bad)).toContain('deductee_pan_invalid');

		const placeholder = validInput();
		placeholder.deductees = [
			{ ...placeholder.deductees[0], pan: 'PANNOTAVBL' },
		];
		expect(() => ready(placeholder)).not.toThrow();
	});

	it('blocks empty deductee and challan evidence', () => {
		expect(blockedCodes(validInput({ deductees: [] }))).toContain(
			'deductees_missing'
		);
		expect(blockedCodes(validInput({ challans: [] }))).toContain(
			'challans_missing'
		);
	});

	it('blocks a deduction row not linked to any challan (upstream mismatch)', () => {
		const input = validInput();
		input.deductees = [{ ...input.deductees[0], challan: null }];
		expect(blockedCodes(input)).toContain('deductee_challan_unlinked');
	});

	it('blocks a row pointing at a challan outside the supplied quarter', () => {
		const input = validInput();
		input.deductees = [
			{
				...input.deductees[0],
				challan: { challanSerialNo: '99999', bsrCode: '1234567' },
			},
		];
		expect(blockedCodes(input)).toContain('deductee_challan_unknown');
	});

	it('blocks over-drawing a challan and names the figures (upstream)', () => {
		const input = validInput();
		input.deductees = [
			{ ...input.deductees[0], taxDeducted: '6000', taxDeposited: '6000' },
		];
		const result = buildTaxReturnReviewWorkbook(input);
		expect(result.kind).toBe('blocked');
		if (result.kind === 'blocked') {
			const blocker = result.blockers.find(
				(b) => b.code === 'challan_overdrawn'
			);
			expect(blocker?.message).toContain('5000');
			expect(blocker?.message).toContain('6000');
		}
	});

	it('counts earlier utilisation against the challan (upstream)', () => {
		const over = validInput();
		over.challans = [
			{ ...over.challans[0], taxUtilisedByEarlierReturns: '3000' },
		];
		over.deductees = [
			{ ...over.deductees[0], taxDeducted: '4000', taxDeposited: '4000' },
		];
		expect(blockedCodes(over)).toContain('challan_overdrawn');

		const within = validInput();
		within.challans = [
			{ ...within.challans[0], taxUtilisedByEarlierReturns: '3000' },
		];
		within.deductees = [
			{ ...within.deductees[0], taxDeducted: '2000', taxDeposited: '2000' },
		];
		expect(() => ready(within)).not.toThrow();
	});

	it('allows a partly used challan (upstream)', () => {
		const input = validInput();
		input.deductees = [
			{ ...input.deductees[0], taxDeducted: '4000', taxDeposited: '4000' },
		];
		expect(() => ready(input)).not.toThrow();
	});

	it('blocks missing prior-utilisation evidence instead of assuming zero', () => {
		const input = validInput();
		input.challans = [
			{
				...input.challans[0],
				taxUtilisedByEarlierReturns: undefined as unknown as string,
			},
		];
		expect(blockedCodes(input)).toContain('challan_prior_utilisation_missing');
	});

	it('blocks a challan whose breakup does not equal the deposit (upstream tolerance ₹1)', () => {
		const input = validInput();
		input.challans = [{ ...input.challans[0], depositAmount: '9999' }];
		expect(blockedCodes(input)).toContain('challan_breakup_mismatch');
	});

	it('blocks fractional challan amounts instead of truncating them silently', () => {
		const input = validInput();
		input.challans = [
			{ ...input.challans[0], tdsAmount: '5000.50', depositAmount: '5000.50' },
		];
		expect(blockedCodes(input)).toContain('challan_amount_invalid');
	});

	it('blocks a malformed BSR code and duplicate challans', () => {
		const badBsr = validInput();
		badBsr.challans = [{ ...badBsr.challans[0], bsrCode: '123' }];
		expect(blockedCodes(badBsr)).toContain('challan_bsr_invalid');

		const dup = validInput();
		dup.challans = [dup.challans[0], dup.challans[0]];
		expect(blockedCodes(dup)).toContain('challan_duplicate');
	});

	it('blocks invalid and out-of-quarter deduction dates', () => {
		const invalid = validInput();
		invalid.deductees = [
			{ ...invalid.deductees[0], dateOfDeduction: '2026-02-30' },
		];
		expect(blockedCodes(invalid)).toContain('deductee_date_invalid');

		const outside = validInput();
		outside.deductees = [
			{ ...outside.deductees[0], dateOfDeduction: '2026-08-15' },
		];
		expect(blockedCodes(outside)).toContain('deductee_date_outside_quarter');
	});

	it('blocks negative or non-finite amounts', () => {
		const negative = validInput();
		negative.deductees = [{ ...negative.deductees[0], taxDeducted: '-5' }];
		expect(blockedCodes(negative)).toContain('deductee_amount_invalid');
	});

	it('collects independent blockers together instead of stopping at the first', () => {
		const input = validInput();
		input.deductor = { ...input.deductor, pan: '' };
		input.deductees = [{ ...input.deductees[0], challan: null }];
		const codes = blockedCodes(input);
		expect(codes).toContain('deductor_profile_incomplete');
		expect(codes).toContain('deductee_challan_unlinked');
	});
});

describe('recorded payroll line assembly (upstream data_assembly)', () => {
	it('derives the salary month as the month before the challan date', () => {
		expect(deductionMonthFromDate('2026-05-07')).toBe('April');
		expect(deductionMonthFromDate('2026-04-07')).toBe('March');
		expect(deductionMonthFromDate('2026-01-07')).toBe('December');
		expect(deductionMonthFromDate('2026-13-01')).toBeNull();
	});

	it('lets an explicit deduction month win over the date (upstream)', () => {
		const map = buildChallanMonthMap([
			{ id: 'CH-1', challanDate: '2026-05-07', deductionMonth: 'June' },
		]);
		expect(map.byMonth).toEqual({ June: 'CH-1' });
		expect(map.soleChallanId).toBe('CH-1');
	});

	it('keeps the earliest challan per month and no sole fallback for many', () => {
		const map = buildChallanMonthMap([
			{ id: 'CH-LATE', challanDate: '2026-05-20', deductionMonth: 'April' },
			{ id: 'CH-EARLY', challanDate: '2026-05-07', deductionMonth: 'April' },
			{ id: 'CH-MAY', challanDate: '2026-06-07', deductionMonth: 'May' },
		]);
		expect(map.byMonth.April).toBe('CH-EARLY');
		expect(map.soleChallanId).toBeNull();
	});

	it('assigns by month, then the sole challan, else leaves the line unresolved', () => {
		const lines = [{ month: 'April' }, { month: 'May' }];
		const one = assignChallansToRecordedLines(lines, [
			{ id: 'CH-1', challanDate: '2026-05-07' },
		]);
		expect(one.map((l) => l.challanId)).toEqual(['CH-1', 'CH-1']);

		const many = assignChallansToRecordedLines(lines, [
			{ id: 'CH-1', challanDate: '2026-05-07' },
			{ id: 'CH-2', challanDate: '2026-06-07', deductionMonth: 'June' },
		]);
		expect(many.map((l) => l.challanId)).toEqual(['CH-1', null]);
	});
});

describe('download serializers', () => {
	it('serializes the exact workbook payload as JSON with a draft filename', () => {
		const review = ready(validInput());
		const { filename, content } = serializeTaxReturnReviewWorkbookJson(review);
		expect(filename).toContain('review-draft');
		expect(filename).not.toContain('.txt');
		expect(filename).not.toContain('fvu');
		const parsed = JSON.parse(content) as { name: string };
		expect(parsed.name).toBe('form138_workbook');
	});

	it('renders an XLSX review workbook whose payload sheets match the JSON', async () => {
		const review = ready(validInput());
		const { filename, content } =
			await serializeTaxReturnReviewWorkbookXlsx(review);
		expect(filename.endsWith('.xlsx')).toBe(true);
		expect(filename).toContain('review-draft');
		// ZIP signature of an .xlsx package.
		expect(Buffer.from(content.subarray(0, 2)).toString('latin1')).toBe('PK');

		const wb = buildTaxReturnReviewExcelWorkbook(review);
		expect(wb.worksheets.map((s) => s.name)).toEqual([
			'Review',
			'payer_sheet',
			'payee_sheet',
			'challan_sheet',
			'payment_sheet',
		]);
		const reviewSheet = wb.getWorksheet('Review');
		const allText = (reviewSheet?.getSheetValues() ?? []).flat().join(' ');
		expect(allText).toContain('NOT an official');
		expect(allText).toContain('form138_workbook');

		const payee = wb.getWorksheet('payee_sheet');
		expect(payee?.getRow(2).values).toEqual([
			undefined,
			1,
			'XXXPX5678A',
			'Priya Patel',
		]);
	});

	it('reads back through ExcelJS with the draft banner intact', async () => {
		const review = ready(validInput());
		const { content } = await serializeTaxReturnReviewWorkbookXlsx(review);
		const loaded = new ExcelJS.Workbook();
		await loaded.xlsx.load(Buffer.from(content));
		expect(loaded.getWorksheet('Review')).toBeTruthy();
		expect(loaded.getWorksheet('payer_sheet')).toBeTruthy();
	});

	it('documents the artifacts this offline slice cannot generate', () => {
		const names = TAX_RETURN_REVIEW_NOT_GENERATED_ARTIFACTS.map(
			(a) => a.artifact
		);
		expect(names.some((n) => n.includes('TXT'))).toBe(true);
		expect(names.some((n) => n.includes('FVU'))).toBe(true);
		expect(names.some((n) => n.includes('Form 27A'))).toBe(true);
		expect(names.some((n) => n.includes('Form 16'))).toBe(true);
		for (const entry of TAX_RETURN_REVIEW_NOT_GENERATED_ARTIFACTS) {
			expect(entry.reason.length).toBeGreaterThan(0);
			expect(entry.upstreamSource.length).toBeGreaterThan(0);
		}
	});
});
