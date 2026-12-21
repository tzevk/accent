/**
 * Pure HTML renderer for the cash voucher print document.
 *
 * The printout mirrors the physical half-A4 (A5 landscape) petty
 * cash-cheque voucher: company block, title, serial/date/paid-to block,
 * seven-column grid, total strip, and four signature boxes.
 *
 * Money: each line is amount_rs + amount_ps / 100 via shared helpers; the
 * stored voucher.total_amount stays authoritative and is never recalculated.
 * Amount-in-words uses the shared `Rs <words> Only` formatter from the total.
 * Every stored value is escaped at the sink with escapeHtml.
 */

import { formatCurrency, formatDate, formatNumber } from '@/lib/format';
import { escapeHtml } from '@/lib/escape-html';
import { add, div, toNumber } from '@/lib/money';
import { numberToWords } from '@/lib/number-to-words';

export interface CashVoucherPrintLineItem {
	sr_no?: unknown;
	bill_date?: unknown;
	bill_no?: unknown;
	account_head?: unknown;
	amount_rs?: unknown;
	amount_ps?: unknown;
	description?: unknown;
}

export interface CashVoucherPrintVoucher {
	id?: unknown;
	voucher_number?: unknown;
	voucher_date?: unknown;
	paid_to?: unknown;
	project_number?: unknown;
	payment_mode?: unknown;
	total_amount?: unknown;
	amount_in_words?: unknown;
	prepared_by?: unknown;
	checked_by?: unknown;
	approved_by_name?: unknown;
	receiver_signature?: unknown;
}

export interface CashVoucherPrintOption {
	id?: unknown;
	voucher_number?: unknown;
	voucher_date?: unknown;
	paid_to?: unknown;
}

export interface CashVoucherPrintInput {
	voucher: CashVoucherPrintVoucher;
	lineItems: CashVoucherPrintLineItem[];
	secondVoucher?: CashVoucherPrintVoucher | null;
	secondLineItems?: CashVoucherPrintLineItem[];
	voucherOptions?: CashVoucherPrintOption[];
	/** Retained for route compatibility; the paper form has no logo image. */
	logoSrc?: string | null;
}

function toMoneyNumber(value: unknown): number {
	if (value === null || value === undefined || value === '') return 0;
	const n = typeof value === 'number' ? value : Number(String(value).trim());
	return Number.isFinite(n) ? n : 0;
}

/** One line total: rupees plus paise / 100, via the shared money helpers. */
export function lineItemTotalRs(amountRs: unknown, amountPs: unknown): number {
	return toNumber(
		add(toMoneyNumber(amountRs), div(toMoneyNumber(amountPs), 100))
	);
}

/** Stored text for display: em dash when blank, escaped otherwise. */
function text(value: unknown): string {
	if (value === null || value === undefined) return '—';
	const s = String(value).trim();
	return s === '' ? '—' : escapeHtml(s);
}

function plain(value: unknown): string {
	if (value === null || value === undefined) return '';
	const s = String(value).trim();
	return s === '' ? '' : escapeHtml(s);
}

function signatureName(value: unknown): string {
	const s = plain(value);
	return s === '' ? '&nbsp;' : s;
}

function splitAmount(total: number): { rs: string; ps: string } {
	const totalPaise = Math.round(total * 100);
	const rs = Math.floor(totalPaise / 100);
	const ps = totalPaise - rs * 100;
	return {
		rs: formatNumber(rs).replace(/\.00$/, ''),
		ps: String(Math.abs(ps)).padStart(2, '0'),
	};
}

/*
 * Print geometry, derived from the A4 sheet rather than hand-tuned values:
 * - A4 portrait is 210mm x 297mm.
 * - ISO 838 binder holes: 12mm centre from the binding edge, 6mm diameter.
 *   The hole's inner edge reaches 12 + 6/2 = 15mm; a 5mm clearance puts the
 *   voucher border at 20mm from the left edge. Tolerances (centre 12±1mm,
 *   diameter 6±0.5mm) still leave 3.75mm of clearance.
 * - Top, right and bottom page margins stay 4mm, leaving 186mm x 289mm.
 * - The A4 midpoint is 148.5mm. Reserving 4mm clear on each side of that
 *   cut line leaves a 140.5mm voucher height; two vouchers plus the 8mm gap
 *   fill the 289mm printable height exactly for two-on-one-page printing.
 * - The frame border and padding leave 179mm x 134.5mm of content.
 * - Header, footer and gaps are fixed; the table's seven 10.5mm body rows,
 *   two 6mm header rows and 11mm total row fill the remainder.
 * Table columns are percentages of the 179mm content width so the preview
 * scales on narrow screens and the print resolves to exact millimetres.
 */
const PAGE_WIDTH_MM = 210;
const PAGE_HEIGHT_MM = 297;
const PAGE_MARGIN_MM = 4;
const BINDING_HOLE_CENTER_MM = 12;
const BINDING_HOLE_DIAMETER_MM = 6;
const BINDING_HOLE_CLEARANCE_MM = 5;
const BINDING_MARGIN_MM =
	BINDING_HOLE_CENTER_MM +
	BINDING_HOLE_DIAMETER_MM / 2 +
	BINDING_HOLE_CLEARANCE_MM;
const CUT_CLEARANCE_MM = 4;
const SHEET_BORDER_MM = 0.5;
const SHEET_PADDING_X_MM = 3;
const SHEET_PADDING_Y_MM = 2.5;
const SHEET_RADIUS_MM = 3;
const SECTION_GAP_MM = 2;
const HEADER_HEIGHT_MM = 20;
const FOOTER_HEIGHT_MM = 14;
const TABLE_HEAD_ROW_MM = 6;
const TOTAL_ROW_MM = 11;
const MIN_BODY_ROWS = 7;
const HEADER_FIXED_COLUMNS_MM = [66, 41] as const;
const TABLE_FIXED_COLUMNS_MM = [12, 19, 19, 29, 22, 14] as const;

export interface CashVoucherPrintLayout {
	pageWidthMm: number;
	pageHeightMm: number;
	pageMarginMm: number;
	bindingMarginMm: number;
	cutClearanceMm: number;
	printableWidthMm: number;
	printableHeightMm: number;
	sheetWidthMm: number;
	sheetHeightMm: number;
	sheetBorderMm: number;
	sheetPaddingXMm: number;
	sheetPaddingYMm: number;
	sheetRadiusMm: number;
	sectionGapMm: number;
	contentWidthMm: number;
	contentHeightMm: number;
	headerHeightMm: number;
	footerHeightMm: number;
	tableHeightMm: number;
	tableHeadRowMm: number;
	bodyRowMm: number;
	totalRowMm: number;
	minBodyRows: number;
	headerColumnMm: readonly number[];
	tableColumnMm: readonly number[];
}

function computeLayout(): CashVoucherPrintLayout {
	const printableWidthMm = PAGE_WIDTH_MM - BINDING_MARGIN_MM - PAGE_MARGIN_MM;
	const printableHeightMm = PAGE_HEIGHT_MM - PAGE_MARGIN_MM * 2;
	const sheetHeightMm = PAGE_HEIGHT_MM / 2 - CUT_CLEARANCE_MM * 2;
	const contentWidthMm =
		printableWidthMm - (SHEET_BORDER_MM + SHEET_PADDING_X_MM) * 2;
	const contentHeightMm =
		sheetHeightMm - (SHEET_BORDER_MM + SHEET_PADDING_Y_MM) * 2;
	const tableHeightMm =
		contentHeightMm - HEADER_HEIGHT_MM - FOOTER_HEIGHT_MM - SECTION_GAP_MM * 2;
	const fixedRowMm = TABLE_HEAD_ROW_MM * 2 + TOTAL_ROW_MM;
	const bodyRowMm = (tableHeightMm - fixedRowMm) / MIN_BODY_ROWS;
	const headerFixedMm = HEADER_FIXED_COLUMNS_MM.reduce((a, b) => a + b, 0);
	const tableFixedMm = TABLE_FIXED_COLUMNS_MM.reduce((a, b) => a + b, 0);
	return {
		pageWidthMm: PAGE_WIDTH_MM,
		pageHeightMm: PAGE_HEIGHT_MM,
		pageMarginMm: PAGE_MARGIN_MM,
		bindingMarginMm: BINDING_MARGIN_MM,
		cutClearanceMm: CUT_CLEARANCE_MM,
		printableWidthMm,
		printableHeightMm,
		sheetWidthMm: printableWidthMm,
		sheetHeightMm,
		sheetBorderMm: SHEET_BORDER_MM,
		sheetPaddingXMm: SHEET_PADDING_X_MM,
		sheetPaddingYMm: SHEET_PADDING_Y_MM,
		sheetRadiusMm: SHEET_RADIUS_MM,
		sectionGapMm: SECTION_GAP_MM,
		contentWidthMm,
		contentHeightMm,
		headerHeightMm: HEADER_HEIGHT_MM,
		footerHeightMm: FOOTER_HEIGHT_MM,
		tableHeightMm,
		tableHeadRowMm: TABLE_HEAD_ROW_MM,
		bodyRowMm,
		totalRowMm: TOTAL_ROW_MM,
		minBodyRows: MIN_BODY_ROWS,
		headerColumnMm: [
			...HEADER_FIXED_COLUMNS_MM,
			contentWidthMm - headerFixedMm,
		],
		tableColumnMm: [...TABLE_FIXED_COLUMNS_MM, contentWidthMm - tableFixedMm],
	};
}

export const CASH_VOUCHER_PRINT_LAYOUT = computeLayout();

function mm(value: number): string {
	return `${Number(value.toFixed(3))}mm`;
}

function columnPercent(valueMm: number): string {
	return `${Number(
		((valueMm / CASH_VOUCHER_PRINT_LAYOUT.contentWidthMm) * 100).toFixed(4)
	)}%`;
}

const [companyColumn, titleColumn, metaColumn] =
	CASH_VOUCHER_PRINT_LAYOUT.headerColumnMm.map(columnPercent);
const [
	srColumn,
	dateColumn,
	billColumn,
	headColumn,
	rsColumn,
	psColumn,
	descColumn,
] = CASH_VOUCHER_PRINT_LAYOUT.tableColumnMm.map(columnPercent);
const L = CASH_VOUCHER_PRINT_LAYOUT;

const STYLES = `
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: Arial, Helvetica, sans-serif;
  background: #eceef1;
  color: #111111;
  font-size: 12px;
  line-height: 1.3;
}
.toolbar { max-width: ${mm(L.sheetWidthMm)}; margin: 0 auto; padding: 12px 12px 0; }
.toolbar-row { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.toolbar button {
  display: inline-block;
  padding: 9px 20px;
  font-size: 14px;
  font-weight: 600;
  color: #ffffff;
  background: #64126d;
  border: none;
  border-radius: 6px;
  cursor: pointer;
}
.toolbar button:hover { background: #52105a; }
.add-voucher {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: #222222;
}
.add-voucher select {
  max-width: min(60vw, 360px);
  padding: 8px 10px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #ffffff;
  color: #111111;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.print-hint { margin: 10px 0 0; max-width: 80ch; font-size: 13px; color: #444444; }
.sheets {
  position: relative;
  width: ${mm(L.sheetWidthMm)};
  max-width: calc(100vw - 24px);
  margin: 0 auto;
  padding-bottom: 24px;
}
.sheet {
  width: 100%;
  max-width: none;
  min-height: ${mm(L.sheetHeightMm)};
  margin: 12px auto 0;
  padding: ${mm(L.sheetPaddingYMm)} ${mm(L.sheetPaddingXMm)};
  background: #fffef5;
  border: ${mm(L.sheetBorderMm)} solid #171717;
  border-radius: ${mm(L.sheetRadiusMm)};
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.14);
  display: flex;
  flex-direction: column;
  gap: ${mm(L.sectionGapMm)};
}
.cut-line {
  position: absolute;
  left: 0;
  right: 0;
  top: calc(12px + ${mm(L.sheetHeightMm + L.cutClearanceMm)});
  transform: translateY(-50%);
  display: flex;
  align-items: center;
  gap: 2mm;
  color: #555555;
  font-size: 6.5pt;
  font-weight: 600;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  pointer-events: none;
  z-index: 1;
}
.cut-line::before,
.cut-line::after {
  content: "";
  flex: 1 1 0;
  border-top: 0.35mm dotted #666666;
}
.sheet + .sheet { margin-top: ${mm(L.cutClearanceMm * 2)}; }
.voucher-head {
  display: grid;
  grid-template-columns: ${companyColumn} ${titleColumn} ${metaColumn};
  height: ${mm(L.headerHeightMm)};
  border: 0.4mm solid #171717;
  border-radius: 1.8mm;
  overflow: hidden;
}
.company {
  padding: 1.8mm 1.6mm 1.2mm;
  text-align: center;
  font-family: "Times New Roman", Georgia, serif;
}
.company-name {
  margin: 0;
  font-size: 12pt;
  font-weight: 700;
  line-height: 1.12;
  white-space: nowrap;
}
.address {
  margin: 1.2mm 0 0;
  font-size: 6.4pt;
  font-weight: 600;
  line-height: 1.3;
}
.voucher-title {
  border-left: 0.4mm solid #171717;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  font-family: "Times New Roman", Georgia, serif;
  font-weight: 700;
  font-size: 14.5pt;
  line-height: 1.03;
  padding: 1mm;
}
.voucher-meta {
  border-left: 0.4mm solid #171717;
  display: grid;
  grid-template-rows: 58% 42%;
}
.meta-top {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto minmax(0, 1.1fr);
  align-items: center;
  border-bottom: 0.4mm solid #171717;
}
.meta-label {
  padding: 0 1.4mm;
  font-size: 6.8pt;
  font-weight: 600;
  white-space: nowrap;
}
.date-label {
  border-left: 0.4mm solid #171717;
  align-self: stretch;
  display: flex;
  align-items: center;
}
.sr-value {
  text-align: center;
  font-family: "Times New Roman", Georgia, serif;
  font-size: 15pt;
  font-weight: 700;
  line-height: 1.1;
  overflow-wrap: anywhere;
  padding: 0 1mm;
}
.date-value { font-size: 7pt; padding: 0 1.2mm; white-space: nowrap; }
.meta-paidto {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
}
.paidto-value {
  font-family: "Times New Roman", Georgia, serif;
  font-size: 8pt;
  font-weight: 700;
  line-height: 1.15;
  padding: 0 1.4mm;
  overflow-wrap: anywhere;
}
.voucher-table {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
  border: 0.4mm solid #171717;
}
.voucher-table th,
.voucher-table td {
  border: 0.3mm solid #171717;
  padding: 0;
  vertical-align: middle;
}
.voucher-table thead tr {
  height: ${mm(L.tableHeadRowMm)};
}
.voucher-table thead th {
  font-size: 6.4pt;
  font-weight: 600;
  letter-spacing: 0.01em;
  text-align: center;
  line-height: 1.05;
  padding: 0.6mm 0.4mm;
}
.voucher-table .subhead { font-size: 5.6pt; }
.voucher-table tbody td {
  height: ${mm(L.bodyRowMm)};
  font-size: 7pt;
  padding: 0.5mm 1mm;
  overflow-wrap: anywhere;
}
.col-sr { width: ${srColumn}; }
.col-date { width: ${dateColumn}; }
.col-bill { width: ${billColumn}; }
.col-head { width: ${headColumn}; }
.col-rs { width: ${rsColumn}; }
.col-ps { width: ${psColumn}; }
.col-desc { width: ${descColumn}; }
.center { text-align: center; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.desc-cell { white-space: normal; }
.total-row td { height: ${mm(L.totalRowMm)}; }
.total-row .paidby {
  padding: 0.8mm 1.6mm;
  font-size: 11pt;
  text-align: center;
  white-space: nowrap;
}
.total-row .paidby strong {
  font-weight: 700;
  text-decoration: underline;
  text-decoration-thickness: 0.35mm;
}
.total-row .total-label {
  font-size: 6.6pt;
  font-weight: 600;
  text-align: center;
  letter-spacing: 0.02em;
  padding: 0 1mm;
}
.total-row .total-value {
  text-align: right;
  font-size: 7.5pt;
  font-weight: 700;
  padding: 0.5mm 1.6mm;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.total-row .words-cell {
  padding: 0.9mm 1.6mm;
  vertical-align: middle;
}
.words-label {
  display: block;
  font-size: 6.6pt;
  font-weight: 600;
  line-height: 1.15;
}
.words-value {
  display: block;
  margin-top: 0.7mm;
  font-size: 7pt;
  font-style: italic;
  line-height: 1.2;
  overflow-wrap: anywhere;
}
.voucher-foot {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  border: 0.4mm solid #171717;
  border-radius: 1.8mm;
  overflow: hidden;
  min-height: ${mm(L.footerHeightMm)};
}
.sig {
  border-left: 0.4mm solid #171717;
  padding: 1mm;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.8mm;
  text-align: center;
}
.sig:first-child { border-left: 0; }
.sig-name {
  margin: 0;
  min-height: 1.1em;
  font-size: 6.8pt;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.sig-caption {
  margin: 0;
  font-size: 6.8pt;
  font-weight: 600;
  letter-spacing: 0.02em;
  text-transform: uppercase;
  overflow-wrap: break-word;
}
.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
@media (max-width: 640px) {
  .sheet { padding: 2mm; }
}
@page { size: A4 portrait; margin: ${mm(L.pageMarginMm)} ${mm(L.pageMarginMm)} ${mm(L.pageMarginMm)} ${mm(L.bindingMarginMm)}; }
@media print {
  html, body { background: #ffffff; }
  body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .no-print { display: none !important; }
  .sheets {
    width: ${mm(L.sheetWidthMm)};
    max-width: none;
    margin: 0;
    padding-bottom: 0;
  }
  .cut-line { top: ${mm(L.sheetHeightMm + L.cutClearanceMm)}; }
  .sheet {
    width: ${mm(L.sheetWidthMm)};
    max-width: none;
    min-height: ${mm(L.sheetHeightMm)};
    margin: 0;
    padding: ${mm(L.sheetPaddingYMm)} ${mm(L.sheetPaddingXMm)};
    background: #ffffff;
    border: ${mm(L.sheetBorderMm)} solid #171717;
    border-radius: ${mm(L.sheetRadiusMm)};
    box-shadow: none;
  }
  .sheet + .sheet { margin-top: ${mm(L.cutClearanceMm * 2)}; }
  .voucher-head,
  .voucher-foot,
  .total-row { break-inside: avoid; }
  .voucher-table thead { display: table-header-group; }
  .voucher-table tr { break-inside: avoid; }
}
`.trim();

const PRINT_SCRIPT = `
(function () {
  function getParam(name) {
    try {
      return new URLSearchParams(window.location.search).get(name);
    } catch (e) {
      return null;
    }
  }
  var addVoucher = document.getElementById('add-voucher');
  if (addVoucher) {
    addVoucher.addEventListener('change', function () {
      try {
        var url = new URL(window.location.href);
        if (addVoucher.value) url.searchParams.set('secondId', addVoucher.value);
        else url.searchParams.delete('secondId');
        window.location.assign(url.toString());
      } catch (e) {}
    });
  }
  if (getParam('print') !== 'true') return;
  var done = false;
  function go() {
    if (done) return;
    done = true;
    window.print();
  }
  function whenReady() {
    var pending = [];
    if (document.fonts && document.fonts.ready) {
      pending.push(document.fonts.ready.catch(function () {}));
    }
    Promise.all(pending).then(function () {
      if (document.readyState === 'complete') {
        go();
      } else {
        window.addEventListener('load', go, { once: true });
      }
    });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', whenReady, { once: true });
  } else {
    whenReady();
  }
})();
`.trim();

function renderOptionLabel(option: CashVoucherPrintOption): string {
	const id =
		option.id === null || option.id === undefined
			? ''
			: String(option.id).trim();
	const number = String(option.voucher_number ?? '').trim() || `#${id}`;
	const parts = [number];
	const paidTo = String(option.paid_to ?? '').trim();
	if (paidTo) parts.push(paidTo);
	const date = formatDate(option.voucher_date);
	if (date !== '—') parts.push(date);
	return escapeHtml(parts.join(' — '));
}

function renderVoucherSheet(
	voucher: CashVoucherPrintVoucher,
	lineItems: CashVoucherPrintLineItem[]
): string {
	const minRows = CASH_VOUCHER_PRINT_LAYOUT.minBodyRows;
	const totalDisplay = formatCurrency(voucher.total_amount);
	const totalAmount = toMoneyNumber(voucher.total_amount);
	const wordsHtml =
		totalAmount > 0
			? escapeHtml(numberToWords(totalAmount))
			: text(voucher.amount_in_words);

	const rows = lineItems
		.map((item, index) => {
			const rawSr = item.sr_no;
			const sr =
				rawSr === null || rawSr === undefined || String(rawSr).trim() === ''
					? String(index + 1)
					: String(rawSr).trim();
			const lineTotal = lineItemTotalRs(item.amount_rs, item.amount_ps);
			const parts = splitAmount(lineTotal);
			return `<tr>
          <td class="center">${escapeHtml(sr)}</td>
          <td>${escapeHtml(formatDate(item.bill_date))}</td>
          <td>${text(item.bill_no)}</td>
          <td>${text(item.account_head)}</td>
          <td class="num">${escapeHtml(parts.rs)}</td>
          <td class="num">${escapeHtml(parts.ps)}</td>
          <td class="desc-cell">${text(item.description)}<span class="visually-hidden"> ${escapeHtml(formatNumber(lineTotal))}</span></td>
        </tr>`;
		})
		.join('');

	const blankRows = Array.from(
		{ length: Math.max(0, minRows - lineItems.length) },
		() => `<tr>
          <td class="center">&nbsp;</td>
          <td>&nbsp;</td>
          <td>&nbsp;</td>
          <td>&nbsp;</td>
          <td>&nbsp;</td>
          <td>&nbsp;</td>
          <td>&nbsp;</td>
        </tr>`
	).join('');

	const paymentRaw = String(voucher.payment_mode ?? '')
		.trim()
		.toLowerCase();
	const cashSelected = paymentRaw !== 'cheque';
	const paidByHtml = `Paid by ${
		cashSelected ? '<strong>Cash</strong>' : 'Cash'
	} / ${cashSelected ? 'Cheque' : '<strong>Cheque</strong>'}`;

	const signatures: Array<{ name: unknown; caption: string }> = [
		{ name: voucher.prepared_by, caption: 'Prepared by' },
		{ name: voucher.checked_by, caption: 'Checked by' },
		{ name: voucher.approved_by_name, caption: 'Approved by' },
		{ name: voucher.receiver_signature, caption: "Receiver's signature" },
	];
	const signatureHtml = signatures
		.map(
			(sig) => `<div class="sig">
          <p class="sig-name">${signatureName(sig.name)}</p>
          <p class="sig-caption">${sig.caption}</p>
        </div>`
		)
		.join('');

	const projectBlock = String(voucher.project_number ?? '').trim()
		? `<dl class="visually-hidden"><dt>Project</dt><dd>${text(voucher.project_number)}</dd></dl>`
		: '';
	const captionText =
		lineItems.length === 0
			? 'Cash voucher line items. No line items on this voucher.'
			: 'Cash voucher line items';
	const number = String(voucher.voucher_number ?? '').trim();
	const sheetLabel = number
		? `Cash voucher ${escapeHtml(number)}`
		: 'Cash voucher';

	return `<section class="sheet" aria-label="${sheetLabel}">
    <header class="voucher-head">
      <div class="company">
        <p class="company-name">Accent Techno Solutions Pvt. Ltd.</p>
        <p class="address">17/130, Anand Nagar, Neharu Road, Vakola,<br>Santacruz (E), Mumbai - 400 055.</p>
      </div>
      <div class="voucher-title">
        <span>PETTY</span>
        <span>CASH-CHEQUE</span>
        <span>VOUCHER</span>
      </div>
      <div class="voucher-meta">
        <div class="meta-top">
          <span class="meta-label">SR. NO. :</span>
          <span class="sr-value">${text(voucher.voucher_number)}</span>
          <span class="meta-label date-label">DATE :</span>
          <span class="date-value">${escapeHtml(formatDate(voucher.voucher_date))}</span>
        </div>
        <div class="meta-paidto">
          <span class="meta-label">PAID TO :</span>
          <span class="paidto-value">${text(voucher.paid_to)}</span>
        </div>
      </div>
    </header>
    ${projectBlock}

    <table class="voucher-table">
      <caption class="visually-hidden">${captionText}</caption>
      <colgroup>
        <col class="col-sr">
        <col class="col-date">
        <col class="col-bill">
        <col class="col-head">
        <col class="col-rs">
        <col class="col-ps">
        <col class="col-desc">
      </colgroup>
      <thead>
        <tr>
          <th scope="col" rowspan="2">SR. NO.</th>
          <th scope="col" rowspan="2">BILL DATE</th>
          <th scope="col" rowspan="2">BILL NO.</th>
          <th scope="col" rowspan="2">ACCOUNT HEAD</th>
          <th scope="col" colspan="2">AMOUNT</th>
          <th scope="col" rowspan="2">DESCRIPTION</th>
        </tr>
        <tr>
          <th scope="col" class="subhead">RS.</th>
          <th scope="col" class="subhead">PS.</th>
        </tr>
      </thead>
      <tbody>
        ${rows}${blankRows}
      </tbody>
      <tfoot>
        <tr class="total-row">
          <td colspan="3" class="paidby">${paidByHtml}</td>
          <td class="total-label">TOTAL</td>
          <td colspan="2" class="total-value">${escapeHtml(totalDisplay)}</td>
          <td class="words-cell">
            <span class="words-label">Rs. (in Words)</span>
            <span class="words-value">${wordsHtml}</span>
          </td>
        </tr>
      </tfoot>
    </table>

    <footer class="voucher-foot" aria-label="Signatures">
      ${signatureHtml}
    </footer>
  </section>`;
}

/**
 * Render the full standalone print document for one or two cash vouchers.
 * Stored total is authoritative and drives both the numeric total and the
 * `Rs <words> Only` amount in words; line amounts combine rupees and paise.
 * A second voucher is stacked in the bottom half of the same A4 sheet.
 */
export function renderCashVoucherPrintDocument(
	input: CashVoucherPrintInput
): string {
	const {
		voucher,
		lineItems,
		secondVoucher,
		secondLineItems,
		voucherOptions = [],
	} = input;

	const sheets = [renderVoucherSheet(voucher, lineItems)];
	if (secondVoucher) {
		sheets.push(renderVoucherSheet(secondVoucher, secondLineItems ?? []));
	}

	const secondId = secondVoucher?.id;
	const optionHtml = voucherOptions
		.map((option) => {
			const value =
				option.id === null || option.id === undefined
					? ''
					: String(option.id).trim();
			if (!value) return '';
			const selected =
				secondId !== null &&
				secondId !== undefined &&
				String(secondId) === value
					? ' selected'
					: '';
			return `<option value="${escapeHtml(value)}"${selected}>${renderOptionLabel(option)}</option>`;
		})
		.filter(Boolean)
		.join('');
	const showVoucherPicker = optionHtml !== '' || Boolean(secondVoucher);
	const voucherPicker = showVoucherPicker
		? `\n      <label class="add-voucher">
        <span>Add another voucher</span>
        <select id="add-voucher">
          <option value="">${secondVoucher ? 'Remove second voucher' : 'Select voucher…'}</option>${optionHtml}
        </select>
      </label>`
		: '';

	return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Cash Voucher - ${text(voucher.voucher_number)}</title>
  <style>${STYLES}</style>
</head>
<body>
  <div class="toolbar no-print" role="toolbar" aria-label="Print actions">
    <div class="toolbar-row">
      <button type="button" aria-describedby="print-guidance" onclick="window.print()">Print / Save as PDF</button>${voucherPicker}
    </div>
    <p id="print-guidance" class="print-hint"><strong>Printing tip:</strong> In Chrome or Edge, open <strong>More settings</strong> in the print dialog and turn off <strong>Headers and footers</strong>. The voucher prints on the top half of an A4 sheet, with 4mm clear above and below the centre cut and 20mm clear on the left for binder holes. Use Add another voucher to print a second voucher below it on the same sheet.</p>
  </div>

  <main class="sheets">
    <div class="cut-line" aria-hidden="true"><span>Cut here</span></div>
    ${sheets.join('\n    ')}
  </main>

  <script>${PRINT_SCRIPT}</script>
</body>
</html>`;
}
