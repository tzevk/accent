/**
 * Pure HTML renderer for the cash voucher print document.
 *
 * The printout mirrors the physical half-A4 (A5 landscape) petty
 * cash-cheque voucher: company block, title, serial/date/paid-to block,
 * seven-column grid, total strip, and four signature boxes.
 *
 * Money: each line is amount_rs + amount_ps / 100 via shared helpers; the
 * stored voucher.total_amount stays authoritative and is never recalculated.
 * Every stored value is escaped at the sink with escapeHtml.
 */

import { formatCurrency, formatDate, formatNumber } from '@/lib/format';
import { escapeHtml } from '@/lib/escape-html';
import { add, div, toNumber } from '@/lib/money';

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

export interface CashVoucherPrintInput {
	voucher: CashVoucherPrintVoucher;
	lineItems: CashVoucherPrintLineItem[];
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
	const rs = Math.floor(total);
	const ps = Math.round((total - rs) * 100);
	return {
		rs: formatNumber(rs),
		ps: String(ps).padStart(2, '0'),
	};
}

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
.toolbar { max-width: 202mm; margin: 0 auto; padding: 12px 12px 0; }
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
.print-hint { margin: 10px 0 0; max-width: 80ch; font-size: 13px; color: #444444; }
.sheet {
  width: 202mm;
  max-width: calc(100vw - 24px);
  min-height: 138mm;
  margin: 12px auto 32px;
  padding: 2.5mm 3mm;
  background: #fffef5;
  border: 0.5mm solid #171717;
  border-radius: 3mm;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.14);
  display: flex;
  flex-direction: column;
  gap: 2mm;
}
.voucher-head {
  display: grid;
  grid-template-columns: 37.5% 25.5% 37%;
  border: 0.4mm solid #171717;
  border-radius: 1.8mm;
  overflow: hidden;
  min-height: 19.5mm;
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
  padding: 0 1.4mm;
  overflow-wrap: anywhere;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.voucher-table {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
  border: 0.4mm solid #171717;
  border-radius: 1.8mm;
  overflow: hidden;
}
.voucher-table th,
.voucher-table td {
  border: 0.3mm solid #171717;
  padding: 0;
  vertical-align: middle;
}
.voucher-table thead th {
  height: 5.8mm;
  font-size: 6.4pt;
  font-weight: 600;
  letter-spacing: 0.01em;
  text-align: center;
  line-height: 1.05;
  padding: 0.6mm 0.4mm;
}
.voucher-table .subhead { font-size: 5.6pt; }
.voucher-table tbody td {
  height: 8.3mm;
  font-size: 7pt;
  padding: 0.5mm 1mm;
  overflow-wrap: anywhere;
}
.col-sr { width: 6%; }
.col-date { width: 9.5%; }
.col-bill { width: 9.5%; }
.col-head { width: 14%; }
.col-rs { width: 8.5%; }
.col-ps { width: 6.5%; }
.col-desc { width: 46%; }
.center { text-align: center; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.desc-cell { white-space: normal; }
.total-row td { height: 9mm; }
.paidby {
  padding: 0.8mm 1.6mm;
  font-size: 11pt;
  text-align: center;
  white-space: nowrap;
}
.paidby strong {
  font-weight: 700;
  text-decoration: underline;
  text-decoration-thickness: 0.35mm;
}
.total-label {
  font-size: 6.6pt;
  font-weight: 600;
  text-align: center;
  letter-spacing: 0.02em;
}
.total-value {
  text-align: right;
  font-size: 7.5pt;
  font-weight: 700;
  padding: 0.5mm 1.2mm;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.words-label {
  display: block;
  font-size: 6.4pt;
  font-weight: 600;
  line-height: 1.05;
}
.words-value {
  display: block;
  margin-top: 0.7mm;
  font-size: 6.6pt;
  font-style: italic;
  line-height: 1.15;
  overflow-wrap: anywhere;
}
.voucher-foot {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  border: 0.4mm solid #171717;
  border-radius: 1.8mm;
  overflow: hidden;
  min-height: 13.5mm;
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
@page { size: A4 portrait; margin: 4mm; }
@media print {
  html, body { background: #ffffff; }
  body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .no-print { display: none !important; }
  .sheet {
    width: 100%;
    max-width: none;
    min-height: 0;
    margin: 0;
    padding: 0;
    background: #ffffff;
    border: 0;
    border-radius: 0;
    box-shadow: none;
  }
  .sheet { page-break-after: always; }
  .sheet:last-of-type { page-break-after: auto; }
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

/**
 * Render the full standalone print document for one cash voucher.
 * Stored total and stored words are shown verbatim; line amounts combine
 * rupees and paise. Returns a complete HTML page string.
 */
export function renderCashVoucherPrintDocument(
	input: CashVoucherPrintInput
): string {
	const { voucher, lineItems } = input;

	const minRows = 7;
	const totalStored = toMoneyNumber(voucher.total_amount);
	const totalParts = splitAmount(totalStored);
	const totalDisplay = formatCurrency(voucher.total_amount);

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
    <button type="button" aria-describedby="print-guidance" onclick="window.print()">Print / Save as PDF</button>
    <p id="print-guidance" class="print-hint"><strong>Printing tip:</strong> In Chrome or Edge, open <strong>More settings</strong> in the print dialog and turn off <strong>Headers and footers</strong>. The voucher prints on the top half of an A4 sheet at A5 landscape size.</p>
  </div>

  <main class="sheet">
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
          <td colspan="2" class="total-value"><span class="visually-hidden">${escapeHtml(totalDisplay)}</span>${escapeHtml(totalParts.rs)} / ${escapeHtml(totalParts.ps)}</td>
          <td>
            <span class="words-label">Rs. (in Words)</span>
            <span class="words-value">${text(voucher.amount_in_words)}</span>
          </td>
        </tr>
      </tfoot>
    </table>

    <footer class="voucher-foot" aria-label="Signatures">
      ${signatureHtml}
    </footer>
  </main>

  <script>${PRINT_SCRIPT}</script>
</body>
</html>`;
}
