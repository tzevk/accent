// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import {
	CASH_VOUCHER_PRINT_LAYOUT,
	lineItemTotalRs,
	renderCashVoucherPrintDocument,
	type CashVoucherPrintInput,
} from '@/lib/cash-voucher-print';

function makeInput(
	overrides: Partial<CashVoucherPrintInput> = {}
): CashVoucherPrintInput {
	return {
		voucher: {
			voucher_number: 'CV-0042',
			voucher_date: '2026-10-15',
			paid_to: 'Ravi Sharma',
			project_number: 'PRJ-7',
			payment_mode: 'cash',
			total_amount: '1500.50',
			amount_in_words: 'Rs One Thousand Five Hundred and Fifty Paise Only',
			prepared_by: 'Meera',
			checked_by: 'Arjun',
			approved_by_name: 'Kavita',
			receiver_signature: 'Ravi',
		},
		lineItems: [
			{
				sr_no: 1,
				bill_date: '2026-10-14',
				bill_no: 'B-1',
				account_head: 'Travel',
				amount_rs: '1000',
				amount_ps: '25',
				description: 'Taxi fares',
			},
		],
		logoSrc: 'data:image/png;base64,iVBORw0KGgo=',
		...overrides,
	};
}

/** Text visible in the document: strip tags but keep escaped entities decoded. */
function visibleText(html: string): string {
	return html
		.replace(/<script[\s\S]*?<\/script>/gi, ' ')
		.replace(/<style[\s\S]*?<\/style>/gi, ' ')
		.replace(/<[^>]*>/g, ' ')
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&#039;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/\s+/g, ' ');
}

describe('lineItemTotalRs', () => {
	it('adds paise to rupees', () => {
		expect(lineItemTotalRs('1000', '25')).toBe(1000.25);
	});

	it('handles zero rupees with paise only', () => {
		expect(lineItemTotalRs(0, 5)).toBe(0.05);
	});

	it('treats missing parts as zero', () => {
		expect(lineItemTotalRs('', '')).toBe(0);
		expect(lineItemTotalRs('250', '')).toBe(250);
		expect(lineItemTotalRs(null, undefined)).toBe(0);
	});

	it('ignores non-numeric input instead of producing NaN', () => {
		expect(lineItemTotalRs('abc', 'xyz')).toBe(0);
	});
});

describe('renderCashVoucherPrintDocument', () => {
	it.each([undefined, null, '', '   '])(
		'omits the project detail when no project is set (%j)',
		(projectNumber) => {
			const input = makeInput();
			input.voucher.project_number = projectNumber;
			const document = new DOMParser().parseFromString(
				renderCashVoucherPrintDocument(input),
				'text/html'
			);
			expect(
				Array.from(document.querySelectorAll('dt'), (term) => term.textContent)
			).not.toContain('Project');
			expect(document.body.textContent).toContain('Ravi Sharma');
		}
	);

	it('shows the project detail when a project is set', () => {
		const document = new DOMParser().parseFromString(
			renderCashVoucherPrintDocument(makeInput()),
			'text/html'
		);
		const projectTerm = Array.from(document.querySelectorAll('dt')).find(
			(term) => term.textContent === 'Project'
		);
		expect(projectTerm?.nextElementSibling?.textContent).toBe('PRJ-7');
	});

	it('shows the per-line rupees + paise total', () => {
		const html = renderCashVoucherPrintDocument(makeInput());
		expect(visibleText(html)).toContain('1,000.25');
	});

	it('shows the stored total verbatim with Rs words derived from it', () => {
		const html = renderCashVoucherPrintDocument(
			makeInput({
				voucher: {
					voucher_number: 'CV-0099',
					total_amount: '999999.99',
					amount_in_words: 'Stored words win',
				},
				lineItems: [
					{ sr_no: 1, amount_rs: '1', amount_ps: '0', description: 'Tiny' },
				],
			})
		);
		const text = visibleText(html);
		expect(text).toContain('9,99,999.99');
		expect(text).toContain(
			'Rs Nine Lakh Ninety Nine Thousand Nine Hundred Ninety Nine and Ninety Nine Paise Only'
		);
		expect(text).not.toContain('Stored words win');
		expect(text).toContain('1.00');
	});

	it('escapes a malicious payee and description so they create no tags', () => {
		const html = renderCashVoucherPrintDocument(
			makeInput({
				voucher: {
					voucher_number: 'CV-0001',
					total_amount: '10',
					paid_to: '<img src=x onerror=alert(1)>',
				},
				lineItems: [
					{
						sr_no: 1,
						amount_rs: '10',
						amount_ps: '0',
						description: '<script>alert("pwn")</script>',
					},
				],
			})
		);
		expect(html).not.toContain('<img src=x');
		expect(html).not.toContain('<script>alert');
		expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
		expect(html).toContain('&lt;script&gt;');
		const text = visibleText(html);
		expect(text).toContain('<img src=x onerror=alert(1)>');
		expect(text).toContain('<script>alert("pwn")</script>');
	});

	it('escapes the voucher number in both title and body', () => {
		const html = renderCashVoucherPrintDocument(
			makeInput({
				voucher: {
					voucher_number: 'CV-1"><script>alert(1)</script>',
					total_amount: '5',
				},
				lineItems: [],
			})
		);
		expect(html).not.toContain('"><script>alert(1)</script>');
		expect(visibleText(html)).toContain('CV-1"><script>alert(1)</script>');
	});

	it('retains all entries of a long voucher', () => {
		const lineItems = Array.from({ length: 45 }, (_, i) => ({
			sr_no: i + 1,
			bill_no: `LONG-BILL-${String(i + 1).padStart(3, '0')}`,
			amount_rs: String(10 + i),
			amount_ps: '0',
			description: `Long voucher entry ${i + 1} of 45`,
		}));
		const html = renderCashVoucherPrintDocument(makeInput({ lineItems }));
		const text = visibleText(html);
		for (let i = 1; i <= 45; i++) {
			expect(text).toContain(`Long voucher entry ${i} of 45`);
			expect(text).toContain(`LONG-BILL-${String(i).padStart(3, '0')}`);
		}
	});

	it('renders an empty-lines state with the total and signatures intact', () => {
		const html = renderCashVoucherPrintDocument(
			makeInput({
				voucher: {
					voucher_number: 'CV-0000',
					total_amount: '250.75',
					amount_in_words:
						'Two Hundred Fifty Rupees and Seventy Five Paise Only',
					prepared_by: 'Prep',
					checked_by: 'Check',
					approved_by_name: 'Approve',
					receiver_signature: 'Receive',
				},
				lineItems: [],
			})
		);
		const text = visibleText(html);
		expect(text).toContain('No line items on this voucher.');
		expect(text).toContain('250.75');
		for (const slot of ['Prep', 'Check', 'Approve', 'Receive']) {
			expect(text).toContain(slot);
		}
		for (const caption of [
			'Prepared by',
			'Checked by',
			'Approved by',
			"Receiver's signature",
		]) {
			expect(text).toContain(caption);
		}
	});

	it('renders a text mark when the logo file is missing', () => {
		const html = renderCashVoucherPrintDocument(makeInput({ logoSrc: null }));
		expect(html).not.toContain('<img');
		expect(visibleText(html)).toContain('Accent');
	});

	it('prints the line rupees and paise columns separately and one currency total', () => {
		const document = new DOMParser().parseFromString(
			renderCashVoucherPrintDocument(makeInput()),
			'text/html'
		);
		const cells = Array.from(
			document.querySelectorAll('.voucher-table tbody tr:first-child td'),
			(cell) => cell.textContent?.trim()
		);
		expect(cells[4]).toBe('1,000');
		expect(cells[5]).toBe('25');
		expect(document.querySelector('.total-row .total-value')?.textContent).toBe(
			'₹1,500.50'
		);
	});

	it('lays out the half-A4 voucher with binder and cut clearance', () => {
		const html = renderCashVoucherPrintDocument(makeInput());
		expect(html).toContain(
			'@page { size: A4 portrait; margin: 4mm 4mm 4mm 20mm; }'
		);
		expect(html).toContain(
			'The voucher prints on the top half of an A4 sheet, with 4mm clear above and below the centre cut and 20mm clear on the left for binder holes. Use Add another voucher to print a second voucher below it on the same sheet.'
		);

		const layout = CASH_VOUCHER_PRINT_LAYOUT;
		expect(layout.pageWidthMm).toBe(210);
		expect(layout.pageHeightMm).toBe(297);
		expect(layout.pageMarginMm).toBe(4);
		expect(layout.bindingMarginMm).toBe(20);
		expect(layout.cutClearanceMm).toBe(4);
		expect(layout.printableWidthMm).toBe(186);
		expect(layout.printableHeightMm).toBe(289);
		expect(layout.sheetWidthMm).toBe(186);
		expect(layout.sheetHeightMm).toBe(140.5);
		expect(layout.contentWidthMm).toBe(179);
		expect(layout.contentHeightMm).toBe(134.5);
		expect(layout.tableHeightMm).toBeCloseTo(96.5, 6);
		expect(layout.bodyRowMm).toBeCloseTo(10.5, 6);
		expect(
			layout.bindingMarginMm + layout.sheetWidthMm + layout.pageMarginMm
		).toBe(layout.pageWidthMm);
		expect(layout.sheetHeightMm + layout.cutClearanceMm * 2).toBe(
			layout.pageHeightMm / 2
		);
		expect(
			layout.pageMarginMm + layout.sheetHeightMm + layout.cutClearanceMm
		).toBe(layout.pageHeightMm / 2);
		expect(layout.sheetHeightMm * 2 + layout.cutClearanceMm * 2).toBe(
			layout.printableHeightMm
		);
		expect(
			layout.headerColumnMm.reduce((sum, width) => sum + width, 0)
		).toBeCloseTo(layout.contentWidthMm, 6);
		expect(
			layout.tableColumnMm.reduce((sum, width) => sum + width, 0)
		).toBeCloseTo(layout.contentWidthMm, 6);
		expect(
			layout.tableHeadRowMm * 2 +
				layout.minBodyRows * layout.bodyRowMm +
				layout.totalRowMm
		).toBeCloseTo(layout.tableHeightMm, 6);
		expect(
			layout.headerHeightMm +
				layout.footerHeightMm +
				layout.tableHeightMm +
				layout.sectionGapMm * 2 +
				(layout.sheetBorderMm + layout.sheetPaddingYMm) * 2
		).toBeCloseTo(layout.sheetHeightMm, 6);
	});

	it('keeps the voucher frame in print and pads the words cell', () => {
		const html = renderCashVoucherPrintDocument(makeInput());
		const styles = /<style>([\s\S]*?)<\/style>/i.exec(html)?.[1] ?? '';
		const printRules = styles.slice(styles.indexOf('@media print'));

		expect(printRules).toContain('width: 186mm;');
		expect(printRules).toContain('min-height: 140.5mm;');
		expect(printRules).toContain('border: 0.5mm solid #171717;');
		expect(printRules).not.toContain('border: 0;');
		expect(printRules).toContain('.sheet + .sheet { margin-top: 8mm; }');
		expect(printRules).toContain('.cut-line { top: 144.5mm; }');
		expect(styles).toContain('border-top: 0.35mm dotted #666666;');
		expect(styles).toContain(
			'.total-row .words-cell {\n  padding: 0.9mm 1.6mm;'
		);
		expect(styles).not.toMatch(/\.voucher-table \{[^}]*overflow: hidden/);

		const document = new DOMParser().parseFromString(html, 'text/html');
		const wordsCell = document.querySelector('tfoot .words-cell');
		expect(wordsCell?.textContent).toContain('Rs. (in Words)');
		expect(wordsCell?.textContent).toContain(
			'Rs One Thousand Five Hundred and Fifty Paise Only'
		);
		const cutLine = document.querySelector('.cut-line');
		expect(cutLine?.getAttribute('aria-hidden')).toBe('true');
		expect(cutLine?.textContent?.trim()).toBe('Cut here');
	});

	it('offers to add another voucher when others exist', () => {
		const single = new DOMParser().parseFromString(
			renderCashVoucherPrintDocument(makeInput()),
			'text/html'
		);
		expect(single.getElementById('add-voucher')).toBeNull();
		expect(single.querySelectorAll('.sheet')).toHaveLength(1);

		const html = renderCashVoucherPrintDocument(
			makeInput({
				voucherOptions: [
					{
						id: 43,
						voucher_number: 'CV-0043',
						voucher_date: '2026-10-16',
						paid_to: 'Asha Rao',
					},
					{
						id: 44,
						voucher_number: 'CV-0044',
						voucher_date: '2026-10-17',
						paid_to: 'Bala',
					},
				],
			})
		);
		const document = new DOMParser().parseFromString(html, 'text/html');
		const select = document.getElementById('add-voucher');
		expect(select?.tagName).toBe('SELECT');
		expect(select?.closest('label')?.textContent).toContain(
			'Add another voucher'
		);
		expect(select?.querySelector('option')?.textContent).toBe(
			'Select voucher…'
		);
		const options = Array.from(select?.querySelectorAll('option') ?? []).slice(
			1
		);
		expect(options.map((option) => option.getAttribute('value'))).toEqual([
			'43',
			'44',
		]);
		expect(options[0].textContent).toContain('CV-0043');
		expect(options[0].textContent).toContain('Asha Rao');
		expect(select?.querySelector('option[selected]')).toBeNull();
	});

	it('prints a second voucher below the first and marks it selected', () => {
		const html = renderCashVoucherPrintDocument(
			makeInput({
				secondVoucher: {
					id: 43,
					voucher_number: 'CV-0043',
					voucher_date: '2026-10-16',
					paid_to: 'Asha Rao',
					payment_mode: 'cheque',
					total_amount: '600',
					amount_in_words: 'Stale stored words',
					prepared_by: 'Meera',
				},
				secondLineItems: [
					{
						sr_no: 1,
						bill_date: '2026-10-16',
						bill_no: 'B-2',
						account_head: 'Travel',
						amount_rs: '600',
						amount_ps: '00',
						description: 'Cab',
					},
				],
				voucherOptions: [
					{
						id: 43,
						voucher_number: 'CV-0043',
						voucher_date: '2026-10-16',
						paid_to: 'Asha Rao',
					},
					{
						id: 44,
						voucher_number: 'CV-0044',
						voucher_date: '2026-10-17',
						paid_to: 'Bala',
					},
				],
			})
		);
		const document = new DOMParser().parseFromString(html, 'text/html');
		const sheets = document.querySelectorAll('.sheet');
		expect(sheets).toHaveLength(2);
		expect(sheets[0].textContent).toContain('CV-0042');
		expect(sheets[0].textContent).toContain(
			'Rs One Thousand Five Hundred and Fifty Paise Only'
		);
		expect(sheets[1].textContent).toContain('CV-0043');
		expect(sheets[1].textContent).toContain('Asha Rao');
		expect(sheets[1].textContent).toContain('B-2');
		expect(sheets[1].textContent).toContain('Rs Six Hundred Only');
		const select = document.getElementById('add-voucher');
		expect(select?.querySelector('option')?.textContent).toBe(
			'Remove second voucher'
		);
		const selected = select?.querySelector('option[selected]');
		expect(selected?.getAttribute('value')).toBe('43');
		expect(html).toContain("searchParams.set('secondId'");
	});
});
