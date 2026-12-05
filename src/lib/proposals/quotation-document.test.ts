import { describe, expect, it } from 'vitest';
import { escapeHtml } from '@/lib/escape-html';
import {
	createQuotationContent,
	getQuotationTotals,
	quotationSections,
	type QuotationBlock,
	type QuotationContent,
} from '@/lib/proposals/quotation';
import { renderQuotationHtml } from '@/lib/proposals/quotation-document';

type TableBlock = Extract<QuotationBlock, { kind: 'table' }>;
type TableColumn = {
	key: string;
	label: string;
	kind: 'serial' | 'text' | 'amount' | 'percent';
};

function asTableBlock(block: QuotationBlock): TableBlock | null {
	return block.kind === 'table' ? block : null;
}

const tableBlocks = quotationSections.flatMap((definition) =>
	definition.blocks.flatMap((block) => {
		const table = asTableBlock(block);
		return table ? [{ definition, block: table }] : [];
	})
);

function cellValue(column: TableColumn, rowIndex: number): string {
	if (column.kind === 'serial') return String(rowIndex + 1);
	if (column.kind === 'amount') return rowIndex === 0 ? '1000' : '2000';
	if (column.kind === 'percent') return rowIndex === 0 ? '40' : '60';
	return `${column.label} row ${rowIndex + 1}`;
}

/** Every field/table is populated so shape and escaping tests see real cells. */
function syntheticContent(
	projectTitle = 'Synthetic Project'
): QuotationContent {
	const content = createQuotationContent(projectTitle);
	content.basis = 'Synthetic basis for document rendering';

	for (const definition of quotationSections) {
		const section = content.sections[definition.id];
		section.applicable = true;

		for (const block of definition.blocks) {
			if (block.kind !== 'table') {
				section.fields[block.key] =
					block.kind === 'prose'
						? `<p><strong>${definition.id}-${block.key}</strong> body</p>`
						: `text ${definition.id}-${block.key}`;
				continue;
			}

			const columns: readonly TableColumn[] = block.columns;
			section.rows = [0, 1].map((rowIndex) =>
				Object.fromEntries(
					columns.map((column) => [column.key, cellValue(column, rowIndex)])
				)
			);
		}
	}

	return content;
}

function sectionHtml(html: string, id: string): string {
	const match = html.match(
		new RegExp(
			`<section class="quotation-section" data-section-id="${id}">([\\s\\S]*?)</section>`
		)
	);
	expect(match).not.toBeNull();
	return match?.[1] ?? '';
}

function tableHtml(html: string, id: string): string {
	const match = html.match(
		new RegExp(`<table[^>]*data-section-id="${id}"[^>]*>([\\s\\S]*?)</table>`)
	);
	expect(match).not.toBeNull();
	return match?.[1] ?? '';
}

describe('renderQuotationHtml — document structure', () => {
	it('renders all eighteen sections in fixed order and the six fixed table shapes', () => {
		const html = renderQuotationHtml(syntheticContent(), {
			revisionNumber: 0,
			draft: false,
		});

		const headings = Array.from(
			html.matchAll(/<h2 class="section-heading">([\s\S]*?)<\/h2>/g),
			(match) => match[1].replace(/<[^>]*>/g, '')
		);
		expect(headings).toHaveLength(18);
		expect(headings.map((heading) => heading.split('.')[0])).toEqual(
			Array.from({ length: 18 }, (_, index) => String(index + 1))
		);

		expect(html.match(/<table\b/g)).toHaveLength(6);
		expect(tableBlocks.map(({ definition }) => definition.id)).toEqual([
			'7',
			'8',
			'9',
			'11',
			'17',
			'18',
		]);

		for (const { definition, block } of tableBlocks) {
			const columns: readonly TableColumn[] = block.columns;
			const table = tableHtml(html, definition.id);
			const headers = Array.from(
				table.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g),
				(match) => match[1]
			);
			expect(headers).toEqual(
				columns.map((column) => escapeHtml(column.label))
			);
			expect(headers).toHaveLength(columns.length);
		}
	});

	it('shows Not applicable for an explicitly optional section without dropping its heading', () => {
		const content = syntheticContent();
		content.sections['2'].applicable = false;

		const html = renderQuotationHtml(content, {
			revisionNumber: 1,
			draft: false,
		});
		const section = sectionHtml(html, '2');

		expect(section).toContain('Not applicable.');
		expect(section).not.toContain('2-included body');
		expect(html.match(/<h2 class="section-heading">/g)).toHaveLength(18);
	});
});

describe('renderQuotationHtml — escaping', () => {
	it('escapes plain text at every sink and keeps only sanitized prose markup', () => {
		const content = syntheticContent(
			'Project <script>alert(1)</script> & "Alpha"'
		);
		content.basis = 'Basis <img src=x onerror=alert(2)>';
		content.sections['1'].fields.projectCoordination =
			'<p><strong>Kept bold</strong></p><script>alert(3)</script><img src=x onerror=alert(4)><p>Body tail</p>';
		content.sections['11'].fields.totalDuration = '<em>10 Weeks</em>';
		content.sections['8'].rows[0].requiredInput = '<b>literal input</b>';

		const html = renderQuotationHtml(content, {
			revisionNumber: 0,
			draft: false,
			logoSrc: '/accent-logo.png',
		});

		expect(html).toContain(
			'Project &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;Alpha&quot;'
		);
		expect(html).toContain('&lt;img src=x onerror=alert(2)&gt;');
		expect(html).toContain('&lt;em&gt;10 Weeks&lt;/em&gt;');
		expect(html).toContain('&lt;b&gt;literal input&lt;/b&gt;');
		expect(html).toContain('<strong>Kept bold</strong>');
		expect(html).toContain('<p>Body tail</p>');
		expect(html).not.toMatch(/<script/i);
		expect(html).not.toMatch(/<img[^>]*onerror/i);
		expect(html).not.toMatch(/\sonerror="/i);
	});

	it('escapes the logo attribute and defaults to the local Accent asset', () => {
		const content = syntheticContent();
		const defaultLogo = renderQuotationHtml(content, {
			revisionNumber: 2,
			draft: false,
		});
		expect(defaultLogo).toContain('src="/accent-logo.png"');

		const hostileLogo = renderQuotationHtml(content, {
			revisionNumber: 2,
			draft: false,
			logoSrc: 'x" onerror="alert(5)',
		});
		expect(hostileLogo).not.toMatch(/\sonerror="/);
		expect(hostileLogo).toContain('&quot;');
	});
});

describe('renderQuotationHtml — linked totals', () => {
	it('renders licensing, calculated professional fees, words and payment percentages', () => {
		const content = syntheticContent();
		const totals = getQuotationTotals(content);
		const html = renderQuotationHtml(content, {
			revisionNumber: 3,
			draft: false,
		});

		expect(html).toContain('Total Licensing Package');
		expect(html).toContain(escapeHtml(totals.licensingTotal));
		expect(html).toContain('Total Professional Fees');
		expect(html).toContain(escapeHtml(totals.professionalFees));
		expect(html).toContain(escapeHtml(totals.professionalFeesInWords));

		const payment = sectionHtml(html, '18');
		expect(payment).toContain('<td class="cell-percent">40%</td>');
		expect(payment).toContain('<td class="cell-percent">60%</td>');
		expect(payment).not.toContain('total-row');

		const feeStart = html.indexOf(
			'<section class="quotation-section" data-section-id="17">'
		);
		const paymentStart = html.indexOf(
			'<section class="quotation-section" data-section-id="18">'
		);
		const wordsStart = html.indexOf(escapeHtml(totals.professionalFeesInWords));
		expect(wordsStart).toBeGreaterThan(feeStart);
		expect(wordsStart).toBeLessThan(paymentStart);
	});

	it('recalculates the fee total when linked licensing changes', () => {
		const content = syntheticContent();
		const before = getQuotationTotals(content).professionalFees;

		content.sections['7'].rows[0].amount = '5000';
		const after = getQuotationTotals(content).professionalFees;

		expect(after).not.toBe(before);
		const html = renderQuotationHtml(content, {
			revisionNumber: 4,
			draft: false,
		});
		expect(html).toContain(escapeHtml(after));
		expect(html).toContain('₹5,000');
	});
});

describe('renderQuotationHtml — generated fixed rows', () => {
	it('inserts the linked licensing fee after manual rows and omits the empty dash when licensing is the only fee', () => {
		const content = syntheticContent();
		const totals = getQuotationTotals(content);
		let html = renderQuotationHtml(content, {
			revisionNumber: 2,
			draft: false,
		});
		let table = tableHtml(html, '17');

		expect(table).toContain('linked-licensing-row');
		expect(table).toContain('PESO / Statutory Licensing Package');
		expect(table).toContain(escapeHtml(totals.licensingTotal));
		expect(table).toContain('<td class="cell-serial">3</td>');

		content.sections['17'].rows = [];
		const licensingOnlyTotals = getQuotationTotals(content);
		html = renderQuotationHtml(content, {
			revisionNumber: 2,
			draft: false,
		});
		table = tableHtml(html, '17');

		expect(table).toContain('<td class="cell-serial">1</td>');
		expect(table).toContain('PESO / Statutory Licensing Package');
		expect(table).toContain(escapeHtml(licensingOnlyTotals.licensingTotal));
		expect(table).toContain('Total Professional Fees');
		expect(table).not.toContain('&mdash;');
	});

	it('repeats the generated revision in section 14 before its notes', () => {
		const content = syntheticContent();
		content.sections['14'].fields.notes =
			'<p>Notes after the revision marker.</p>';

		const html = renderQuotationHtml(content, {
			revisionNumber: 2,
			draft: false,
		});
		const section = sectionHtml(html, '14');

		expect(section).toContain('<strong>Rev-02:</strong>');
		expect(section.indexOf('Rev-02')).toBeLessThan(
			section.indexOf('Notes after the revision marker.')
		);
		expect(html).toContain('<strong>Quotation Revision:</strong> Rev-02');
	});

	it('moves totalDuration into the fixed duration summary row', () => {
		const content = syntheticContent();
		const totalDuration = content.sections['11'].fields.totalDuration;

		const html = renderQuotationHtml(content, {
			revisionNumber: 2,
			draft: false,
		});
		const section = sectionHtml(html, '11');
		const table = tableHtml(html, '11');

		expect(table).toContain('Total Engineering + Initial Statutory Submission');
		expect(table).toContain(escapeHtml(totalDuration));
		expect(section).not.toContain('Total Duration:</strong>');
	});

	it('adds the fee GST row from section 18 and leaves payment terms intact', () => {
		const content = syntheticContent();
		content.sections['18'].fields.gst = 'GST at 18% as applicable';

		const html = renderQuotationHtml(content, {
			revisionNumber: 2,
			draft: false,
		});
		const fees = tableHtml(html, '17');
		const payment = sectionHtml(html, '18');

		expect(fees).toContain('<td>GST</td>');
		expect(fees).toContain('GST at 18% as applicable');
		expect(fees).not.toContain('Extra as applicable');
		expect(payment).toContain('40%');
		expect(payment).toContain('60%');
		expect(payment).toContain('text 18-paymentTerms');

		content.sections['18'].fields.gst = '';
		const withoutGst = tableHtml(
			renderQuotationHtml(content, {
				revisionNumber: 2,
				draft: false,
			}),
			'17'
		);
		expect(withoutGst).not.toContain('<td>GST</td>');
	});
});

describe('renderQuotationHtml — saved revision input', () => {
	it('renders the stored content and revision it is given, never a later revision', () => {
		const historical = syntheticContent('Historical Alpha');
		historical.sections['4'].fields.scope = 'Historical scope only';
		const historicalHtml = renderQuotationHtml(historical, {
			revisionNumber: 0,
			draft: false,
		});

		const later = syntheticContent('Current Beta');
		later.sections['4'].fields.scope = 'Current scope only';
		const laterHtml = renderQuotationHtml(later, {
			revisionNumber: 7,
			draft: true,
		});

		expect(historicalHtml).toContain('Historical Alpha');
		expect(historicalHtml).toContain('Rev-00');
		expect(historicalHtml).toContain('Historical scope only');
		expect(historicalHtml).not.toContain('Current Beta');
		expect(historicalHtml).not.toContain('Current scope only');

		expect(laterHtml).toContain('Current Beta');
		expect(laterHtml).toContain('Rev-07');
		expect(laterHtml).not.toContain('Historical Alpha');
		expect(laterHtml).not.toContain('Historical scope only');
	});

	it('demarcates a draft preview but leaves saved revisions unmarked', () => {
		const content = syntheticContent();
		const revision = renderQuotationHtml(content, {
			revisionNumber: 5,
			draft: false,
		});
		const draft = renderQuotationHtml(content, {
			revisionNumber: 6,
			draft: true,
		});

		expect(revision).toContain('data-draft="false"');
		expect(revision).not.toContain('Draft — not issued');
		expect(draft).toContain('data-draft="true"');
		expect(draft).toContain('Draft — not issued');
	});
});
