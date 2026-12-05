/**
 * Quotation document renderer (print, PDF and draft preview share this HTML).
 *
 * The stored revision content is the only input: the live Proposal is never
 * consulted here, so a saved revision reprints exactly as it was issued.
 * Prose fields are sanitised at render time as the second XSS layer; every
 * other value is plain text and is escaped at this sink.
 */
import { escapeHtml } from '@/lib/escape-html';
import { sanitizeHtml } from '@/lib/sanitize';
import {
	formatQuotationRevision,
	getQuotationTotals,
	quotationSections,
	type QuotationBlock,
	type QuotationContent,
	type QuotationSectionDefinition,
	type QuotationSectionId,
	type QuotationTotals,
} from '@/lib/proposals/quotation';

export type QuotationDocumentOptions = {
	revisionNumber: number;
	draft: boolean;
	logoSrc?: string;
};

type TableBlock = Extract<QuotationBlock, { kind: 'table' }>;
type TableColumn = {
	key: string;
	label: string;
	kind: 'serial' | 'text' | 'amount' | 'percent';
};

const RUPEE = '\u20b9';
const DEFAULT_LOGO = '/accent-logo.png';
const PRINT_LOGO_TOKEN = '__QUOTATION_PRINT_LOGO__';

/**
 * The print logo becomes a CSS url() token inside <style>. Only the checked
 * repository asset or a base64 PNG data URL may be interpolated, so a hostile
 * logoSrc can never close the style element.
 */
function safePrintLogo(value: string): string {
	if (value === DEFAULT_LOGO) return value;
	if (/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) {
		return value;
	}
	return DEFAULT_LOGO;
}

const DOCUMENT_STYLES = `
  /*
   * ₹ fallback for headless Linux Chromium, whose Open Sans has no U+20B9.
   * Noto Sans Version 2.008 (commit c971829a87e7920f960e7277c3dafd9bedd3c601,
   * https://github.com/googlefonts/noto-fonts/tree/c971829a87e7920f960e7277c3dafd9bedd3c601/hinted/ttf/NotoSans)
   * subset to the rupee glyph, so server PDFs and previews never print a
   * tofu box. Windows keeps Aptos/Arial.
   * Full SIL OFL 1.1 terms and copyright: ./NotoSans-OFL.txt. The WOFF name
   * tables retain IDs 0/13/14 (copyright, license description, license URL).
   */
  @font-face {
    font-family: "Quotation Rupee";
    src: url("data:font/woff;base64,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") format("woff");
    font-weight: 400;
    font-style: normal;
    font-display: block;
    unicode-range: U+20B9;
  }

  @font-face {
    font-family: "Quotation Rupee";
    src: url("data:font/woff;base64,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") format("woff");
    font-weight: 700;
    font-style: normal;
    font-display: block;
    unicode-range: U+20B9;
  }

  :root {
    color-scheme: light;
    --ink: #151515;
    --muted: #5d5d5d;
    --rule: #8f8f8f;
    --table-rule: #202020;
    --table-head: #f1f1f1;
    --table-total: #e9e9e9;
    --highlight: #ffe873;
    --draft: #7a4b00;
    --draft-wash: #fff5d6;
  }

  * { box-sizing: border-box; }

  @page {
    size: 612pt 792pt;
    margin: 98pt 72pt 74pt;

    /*
     * Chromium lays fixed boxes out against the page content box and can wrap
     * them, so print chrome is painted by page-margin boxes instead. The page
     * content box starts at x=72pt/y=98pt; each background offset below is
     * relative to its own margin box, giving the physical 24pt frame.
     */
    @top-left-corner {
      content: "";
      margin: 24pt 0 0 24pt;
      border-top: 1.1pt solid #181818;
      border-left: 1.1pt solid #181818;
    }

    @top-center {
      content: "";
      margin-top: 24pt;
      border-top: 1.1pt solid #181818;
      background-image: url("__QUOTATION_PRINT_LOGO__");
      background-repeat: no-repeat;
      background-position: 0 15pt;
      background-size: 85pt auto;
    }

    @top-right-corner {
      content: "";
      margin: 24pt 24pt 0 0;
      border-top: 1.1pt solid #181818;
      border-right: 1.1pt solid #181818;
    }

    @left-middle {
      content: "";
      margin-left: 24pt;
      border-left: 1.1pt solid #181818;
    }

    @right-middle {
      content: "";
      margin-right: 24pt;
      border-right: 1.1pt solid #181818;
    }

    @bottom-left-corner {
      content: "";
      margin: 0 0 24pt 24pt;
      border-bottom: 1.1pt solid #181818;
      border-left: 1.1pt solid #181818;
    }

    @bottom-center {
      content: "Page " counter(page) " of " counter(pages);
      vertical-align: top;
      margin-bottom: 24pt;
      border-bottom: 1.1pt solid #181818;
      padding-top: 12pt;
      font-family: Aptos, Arial, Helvetica, "Quotation Rupee", "DejaVu Sans", sans-serif;
      font-size: 9pt;
      line-height: 1;
      color: #3b3b3b;
      letter-spacing: 0.1pt;
    }

    @bottom-right-corner {
      content: "";
      margin: 0 24pt 24pt 0;
      border-bottom: 1.1pt solid #181818;
      border-right: 1.1pt solid #181818;
    }
  }

  html {
    background: #ffffff;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  body {
    margin: 0;
    color: var(--ink);
    font-family: Aptos, Arial, Helvetica, "Quotation Rupee", "DejaVu Sans", sans-serif;
    font-size: 10.4pt;
    line-height: 1.4;
    font-kerning: normal;
    text-rendering: geometricPrecision;
  }

  .page-frame {
    position: fixed;
    top: -74pt;
    left: -48pt;
    width: 564pt;
    height: 744pt;
    border: 1.1pt solid #181818;
    pointer-events: none;
    z-index: 2;
  }

  .page-brand {
    position: fixed;
    top: -58pt;
    left: 0;
    width: 85pt;
    height: auto;
    display: block;
    z-index: 3;
  }

  .draft-stamp {
    position: fixed;
    top: -58pt;
    right: 0;
    z-index: 3;
    margin: 0;
    padding: 3pt 7pt 2.6pt;
    border: 0.8pt solid var(--draft);
    background: var(--draft-wash);
    color: var(--draft);
    font-size: 7.4pt;
    font-weight: 700;
    line-height: 1.2;
    letter-spacing: 0.9pt;
    text-transform: uppercase;
  }

  .quotation {
    position: relative;
    z-index: 1;
  }

  .quote-title {
    margin: 0;
    text-align: center;
    font-size: 12.6pt;
    font-weight: 700;
    line-height: 1.28;
    letter-spacing: 0.15pt;
  }

  .quote-title span {
    display: inline-block;
    padding: 0.8pt 6pt 1.6pt;
    background: linear-gradient(
      to bottom,
      transparent 13%,
      var(--highlight) 13%,
      var(--highlight) 89%,
      transparent 89%
    );
    box-decoration-break: clone;
    -webkit-box-decoration-break: clone;
  }

  .project-line {
    margin: 10pt 0 4pt;
    font-size: 10.8pt;
    font-weight: 700;
    line-height: 1.38;
    overflow-wrap: anywhere;
  }

  .meta-line {
    margin: 2.5pt 0;
    font-size: 10.2pt;
    line-height: 1.36;
    overflow-wrap: anywhere;
  }

  .meta-line strong { font-weight: 700; }

  .identity-rule {
    margin: 11pt 0 0;
    border: 0;
    border-top: 1.1pt solid var(--rule);
  }

  .quotation-section {
    margin-top: 15pt;
  }

  .section-heading {
    margin: 0 0 5pt;
    padding-bottom: 3pt;
    border-bottom: 0.8pt solid var(--rule);
    font-size: 11.1pt;
    font-weight: 700;
    line-height: 1.3;
    letter-spacing: 0.1pt;
    break-after: avoid-page;
    page-break-after: avoid;
  }

  .section-body > :first-child { margin-top: 0; }
  .section-body > :last-child { margin-bottom: 0; }

  .not-applicable {
    margin: 3pt 0 0;
    color: var(--muted);
    font-size: 10pt;
    font-style: italic;
  }

  .block-heading {
    margin: 9pt 0 3.5pt;
    font-size: 10.4pt;
    font-weight: 700;
    line-height: 1.35;
    break-after: avoid-page;
    page-break-after: avoid;
  }

  .prose {
    overflow-wrap: break-word;
    word-break: normal;
  }

  .prose p {
    margin: 0 0 5pt;
  }

  .prose ul,
  .prose ol {
    margin: 2pt 0 6pt 16pt;
    padding-left: 3pt;
  }

  .prose li {
    margin: 1.6pt 0;
    padding-left: 1pt;
  }

  .prose h1,
  .prose h2,
  .prose h3 {
    margin: 8pt 0 3.5pt;
    font-size: 10.4pt;
    font-weight: 700;
    line-height: 1.35;
  }

  .prose blockquote {
    margin: 5pt 0 6pt 10pt;
    padding-left: 8pt;
    border-left: 1.5pt solid var(--rule);
    color: #363636;
  }

  .prose pre,
  .prose code {
    font-family: "Cascadia Mono", "Courier New", monospace;
    font-size: 9.4pt;
  }

  .field-line {
    margin: 3pt 0;
    line-height: 1.38;
    overflow-wrap: anywhere;
  }

  .revision-marker {
    margin: 2pt 0 5pt;
    font-size: 10.4pt;
    line-height: 1.38;
    break-after: avoid-page;
    page-break-after: avoid;
  }

  .field-line strong { font-weight: 700; }

  .quotation-section[data-section-id="18"] {
    break-inside: avoid-page;
    page-break-inside: avoid;
  }

  .quotation-section[data-section-id="18"] .section-body > .field-line {
    break-before: avoid-page;
    page-break-before: avoid;
  }

  .table-wrap {
    margin: 5pt 0 7pt;
  }

  .quotation-table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
    font-size: 9.6pt;
    line-height: 1.33;
  }

  .quotation-table col { min-width: 0; }

  .quotation-table thead {
    display: table-header-group;
  }

  .quotation-table tr {
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .quotation-table th,
  .quotation-table td {
    border: 0.7pt solid var(--table-rule);
    padding: 3.6pt 5pt;
    text-align: left;
    vertical-align: top;
    overflow-wrap: anywhere;
  }

  .quotation-table th {
    background: var(--table-head);
    font-weight: 700;
  }

  .quotation-table .cell-serial {
    text-align: left;
    font-variant-numeric: tabular-nums;
  }

  .quotation-table .cell-amount,
  .quotation-table .cell-percent {
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .quotation-table .total-row td {
    background: var(--table-total);
    border-top: 1.1pt solid var(--table-rule);
    font-weight: 700;
  }

  .quotation-table .empty-row td {
    color: var(--muted);
    text-align: center;
    font-style: italic;
  }

  .amount-in-words {
    margin: 7pt 0 0;
    font-size: 9.9pt;
    font-weight: 700;
    line-height: 1.38;
    overflow-wrap: anywhere;
    break-before: avoid-page;
    page-break-before: avoid;
  }

  @media screen {
    html {
      background: #e7e7e4;
    }

    body {
      position: relative;
      width: 612pt;
      min-height: 792pt;
      margin: 16pt auto;
      padding: 98pt 72pt 74pt;
      background: #ffffff;
      box-shadow: 0 3pt 18pt rgba(0, 0, 0, 0.18);
    }

    .page-frame {
      position: absolute;
      inset: 24pt;
      width: auto;
      height: auto;
    }

    .page-brand {
      position: absolute;
      top: 34pt;
      left: 72pt;
    }

    .draft-stamp {
      position: absolute;
      top: 40pt;
      right: 72pt;
    }
  }

  @media print {
    .page-frame,
    .page-brand,
    .draft-stamp {
      display: none;
    }
  }
`;

function isTableBlock(block: QuotationBlock): block is TableBlock {
	return block.kind === 'table';
}

const SECTION_ORDER = [...quotationSections].sort(
	(a, b) => Number(a.id) - Number(b.id)
);

/** Drop any editorial numbering the definition may already carry. */
function sectionHeading(definition: QuotationSectionDefinition): string {
	const title = definition.title.replace(/^\s*\d+\.\s*/, '');
	return `${definition.id}. ${escapeHtml(title)}`;
}

/**
 * Display stored INR values in rupees even when editors entered digits only.
 * Already-qualified values (₹, Rs, INR) are left exactly as stored.
 */
function inRupees(value: string): string {
	const text = value.trim();
	if (text === '') return '';
	if (
		text.includes(RUPEE) ||
		/^rs\.?(\s|$)/i.test(text) ||
		/^inr(\s|$)/i.test(text)
	) {
		return text;
	}
	const amount = /^([+-]?)(\d[\d,]*)(?:\.(\d+))?$/.exec(text);
	if (!amount) return text;

	const digits = amount[2].replace(/,/g, '');
	const lastThree = digits.slice(-3);
	const rest = digits.slice(0, -3);
	const grouped = `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')}${
		rest ? ',' : ''
	}${lastThree}`;
	return `${RUPEE}${amount[1]}${grouped}${amount[3] ? `.${amount[3]}` : ''}`;
}

function inPercent(value: string): string {
	const text = value.trim();
	if (text === '') return '';
	if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) return `${text}%`;
	return text;
}

function cellText(column: TableColumn, value: string): string {
	if (column.kind === 'amount') return escapeHtml(inRupees(value));
	if (column.kind === 'percent') return escapeHtml(inPercent(value));
	return escapeHtml(value);
}

function cellClass(column: TableColumn): string {
	if (column.kind === 'serial') return ' class="cell-serial"';
	if (column.kind === 'amount') return ' class="cell-amount"';
	if (column.kind === 'percent') return ' class="cell-percent"';
	return '';
}

/** Readable, table-specific column proportions from the reference quote. */
function columnWidths(
	sectionId: QuotationSectionId,
	columns: readonly TableColumn[]
): string[] {
	const known: Partial<Record<QuotationSectionId, string[]>> = {
		'7': ['9%', '69%', '22%'],
		'8': ['64%', '36%'],
		'9': ['22%', '78%'],
		'11': ['82%', '18%'],
		'17': ['9%', '69%', '22%'],
		'18': ['80%', '20%'],
	};
	const fixed = known[sectionId];
	if (fixed && fixed.length === columns.length) return fixed;

	return columns.map(() => `${100 / columns.length}%`);
}

type SectionTotalsRow = {
	label: string;
	value: string;
	labelIndex: number;
	valueIndex: number;
};

function sectionTotalsRow(
	sectionId: QuotationSectionId,
	hasRows: boolean,
	totals: QuotationTotals
): SectionTotalsRow | null {
	if (sectionId === '17') {
		return {
			label: 'Total Professional Fees',
			value: totals.professionalFees,
			labelIndex: 1,
			valueIndex: 2,
		};
	}
	if (sectionId === '7' && hasRows && totals.hasLicensing) {
		return {
			label: 'Total Licensing Package',
			value: totals.licensingTotal,
			labelIndex: 1,
			valueIndex: 2,
		};
	}
	return null;
}

function renderTable(
	section: QuotationContent['sections'][QuotationSectionId],
	block: TableBlock,
	sectionId: QuotationSectionId,
	totals: QuotationTotals,
	gstValue: string
): string {
	const columns: readonly TableColumn[] = block.columns;
	const widths = columnWidths(sectionId, columns);
	const colgroup = columns
		.map((_, index) => `<col style="width: ${widths[index]}">`)
		.join('');

	const head = `<thead><tr>${columns
		.map((column) => `<th scope="col">${escapeHtml(column.label)}</th>`)
		.join('')}</tr></thead>`;

	const manualRows = section.rows
		.map(
			(row, rowIndex) =>
				`<tr>${columns
					.map((column) => {
						const stored = String(row[column.key] ?? '');
						const value =
							column.kind === 'serial' && stored.trim() === ''
								? String(rowIndex + 1)
								: stored;
						return `<td${cellClass(column)}>${cellText(column, value)}</td>`;
					})
					.join('')}</tr>`
		)
		.join('');

	const generatedRows: string[] = [];
	if (sectionId === '17' && totals.hasLicensing) {
		const serialIndex = columns.findIndex((column) => column.kind === 'serial');
		const textIndex = columns.findIndex((column) => column.kind === 'text');
		const amountIndex = columns.findIndex((column) => column.kind === 'amount');
		generatedRows.push(
			`<tr class="linked-licensing-row">${columns
				.map((_, index) => {
					if (index === serialIndex) {
						return `<td class="cell-serial">${section.rows.length + 1}</td>`;
					}
					if (index === amountIndex) {
						return `<td class="cell-amount">${escapeHtml(
							totals.licensingTotal
						)}</td>`;
					}
					if (index === textIndex) {
						return '<td>PESO / Statutory Licensing Package</td>';
					}
					return '<td></td>';
				})
				.join('')}</tr>`
		);
	}

	if (sectionId === '11') {
		const totalDuration = String(section.fields.totalDuration ?? '').trim();
		if (totalDuration) {
			generatedRows.push(
				`<tr class="total-row duration-summary-row"><td>Total Engineering + Initial Statutory Submission</td><td>${escapeHtml(
					totalDuration
				)}</td></tr>`
			);
		}
	}

	const rows =
		section.rows.length === 0 && generatedRows.length === 0
			? `<tr class="empty-row"><td colspan="${columns.length}">&mdash;</td></tr>`
			: `${manualRows}${generatedRows.join('')}`;

	const total = sectionTotalsRow(sectionId, section.rows.length > 0, totals);
	const totalRow = total
		? `<tr class="total-row">${columns
				.map((column, index) => {
					if (index === total.valueIndex) {
						return `<td${cellClass(column)}>${escapeHtml(total.value)}</td>`;
					}
					if (index === total.labelIndex) {
						return `<td>${escapeHtml(total.label)}</td>`;
					}
					return '<td></td>';
				})
				.join('')}</tr>`
		: '';

	const gstRow =
		sectionId === '17' && gstValue
			? `<tr class="gst-row"><td></td><td>GST</td><td>${escapeHtml(
					gstValue
				)}</td></tr>`
			: '';

	return `<div class="table-wrap"><table class="quotation-table" data-quotation-table="true" data-section-id="${sectionId}">${colgroup}${head}<tbody>${rows}${totalRow}${gstRow}</tbody></table></div>`;
}

function renderSection(
	definition: QuotationSectionDefinition,
	content: QuotationContent,
	totals: QuotationTotals,
	revision: string
): string {
	const section = content.sections[definition.id];
	const gstValue =
		definition.id === '17'
			? String(content.sections['18']?.fields.gst ?? '').trim()
			: '';
	const blocks = definition.blocks
		.map((block) => {
			if (isTableBlock(block)) {
				return renderTable(section, block, definition.id, totals, gstValue);
			}

			if (
				definition.id === '11' &&
				block.kind === 'text' &&
				block.key === 'totalDuration'
			) {
				return '';
			}

			if (block.kind === 'text') {
				const value = String(section.fields[block.key] ?? '').trim();
				if (value === '') return '';
				const label = block.label.trim();
				return `<p class="field-line">${
					label ? `<strong>${escapeHtml(label)}:</strong> ` : ''
				}${escapeHtml(value)}</p>`;
			}

			const body = sanitizeHtml(section.fields[block.key] ?? '');
			if (body === '') return '';
			const heading = block.heading
				? `<h3 class="block-heading">${escapeHtml(block.heading)}</h3>`
				: '';
			return `${heading}<div class="prose">${body}</div>`;
		})
		.join('');

	const revisionMarker =
		definition.id === '14'
			? `<p class="revision-marker"><strong>${escapeHtml(
					revision
				)}:</strong></p>`
			: '';

	const words =
		definition.id === '17' && totals.professionalFeesInWords.trim()
			? `<p class="amount-in-words">${escapeHtml(
					totals.professionalFeesInWords
				)}</p>`
			: '';

	const applicable = section.applicable
		? `${revisionMarker}${blocks}${words}`
		: `<p class="not-applicable">Not applicable.</p>`;

	return `<section class="quotation-section" data-section-id="${definition.id}">
      <h2 class="section-heading">${sectionHeading(definition)}</h2>
      <div class="section-body">${applicable}</div>
    </section>`;
}

/**
 * Completion document markup for one stored quotation revision (or one draft
 * for preview). No app chrome, no scripts and no remote resources: the logo is
 * the only image and a server PDF always supplies it as a data URL.
 */
export function renderQuotationHtml(
	content: QuotationContent,
	options: QuotationDocumentOptions
): string {
	const totals = getQuotationTotals(content);
	const revision = formatQuotationRevision(options.revisionNumber);
	const logoSrc = options.logoSrc || DEFAULT_LOGO;
	const styles = DOCUMENT_STYLES.replace(PRINT_LOGO_TOKEN, () =>
		safePrintLogo(logoSrc)
	);
	const draftLabel = options.draft ? 'Draft \u2014 not issued' : '';
	const title = `Quotation ${revision}`;
	const safeTitle = escapeHtml(title);
	const projectTitle = String(content.projectTitle ?? '').trim();
	const basis = String(content.basis ?? '').trim();

	const sections = SECTION_ORDER.map((definition) =>
		renderSection(definition, content, totals, revision)
	).join('\n');

	const draftStamp = options.draft
		? `<p class="draft-stamp" role="note">${escapeHtml(draftLabel)}</p>`
		: '';

	return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light only">
  <title>${safeTitle}</title>
  <style>${styles}</style>
</head>
<body data-draft="${options.draft ? 'true' : 'false'}">
  <div class="page-frame" aria-hidden="true"></div>
  <img class="page-brand" src="${escapeHtml(logoSrc)}" alt="Accent Techno Solutions">
  ${draftStamp}

  <main class="quotation" aria-label="Technical and commercial quotation">
    <header class="identity">
      <h1 class="quote-title"><span>REVISED TECHNICAL &amp; COMMERCIAL QUOTATION</span></h1>
      <p class="project-line">Project:- ${escapeHtml(projectTitle)}</p>
      <p class="meta-line"><strong>Quotation Revision:</strong> ${escapeHtml(revision)}</p>
      ${basis ? `<p class="meta-line"><strong>Basis:</strong> ${escapeHtml(basis)}</p>` : ''}
      <hr class="identity-rule">
    </header>

    ${sections}
  </main>
</body>
</html>`;
}
