import { describe, expect, it } from 'vitest';
import {
	createQuotationContent,
	formatQuotationRevision,
	getQuotationTotals,
	quotationContentSchema,
	quotationSections,
	validateQuotationRevision,
	type QuotationContent,
	type QuotationSectionId,
	type QuotationValidationIssue,
} from '@/lib/proposals/quotation';

const ALL_SECTION_IDS = Array.from(
	{ length: 18 },
	(_, index) => String(index + 1) as QuotationSectionId
);

/** A publishable baseline: optional sections N/A, mandatory sections filled. */
function completeQuotation(): QuotationContent {
	const content = createQuotationContent(
		'Design, Detailed Engineering & Statutory Licensing Support'
	);

	for (const definition of quotationSections) {
		if (definition.optional) {
			content.sections[definition.id].applicable = false;
		}
	}

	content.sections['1'].fields.projectCoordination =
		'<p>Coordinate with the client and engineering disciplines.</p>';
	content.sections['1'].fields.processMechanical =
		'<p>Prepare the design basis and engineering calculations.</p>';
	content.sections['17'].rows = [
		{
			serial: '1',
			description: 'Complete engineering and detailed design',
			amount: '700000',
		},
	];
	content.sections['18'].rows = [
		{ milestone: 'On mobilisation', payment: '40' },
		{ milestone: 'On final documentation', payment: '60' },
	];
	return content;
}

function activateLicensing(
	content: QuotationContent,
	amounts: string[] = ['120000', '430000']
): QuotationContent {
	const section = content.sections['7'];
	section.applicable = true;
	section.fields.deliverables =
		'<p>Submit the licensing dossier and final documentation.</p>';
	section.rows = amounts.map((amount, index) => ({
		serial: String(index + 1),
		activity: `Licensing activity ${index + 1}`,
		amount,
	}));
	return content;
}

function issuesFor(
	issues: QuotationValidationIssue[],
	sectionId: QuotationSectionId | null
) {
	return issues.filter((issue) => issue.sectionId === sectionId);
}

// ── Definitions ─────────────────────────────────────────────────────

describe('quotationSections', () => {
	it('defines the 18 fixed headings in order', () => {
		expect(quotationSections.map((section) => section.id)).toEqual(
			ALL_SECTION_IDS
		);
		expect(quotationSections.map((section) => section.title)).toEqual([
			'Scope of Work',
			'Piping & Layout Engineering',
			'Civil, Structural & Architectural Engineering',
			'Instrumentation & Control Engineering',
			'Firefighting Interface — SPACE ALLOCATION ONLY',
			'Electrical Interface — SPACE ALLOCATION ONLY',
			'PESO / Statutory Licensing Scope',
			'Inputs Required from Client',
			'Deliverables',
			'Software',
			'Duration',
			'Mode of Delivery',
			'Quotation Validity',
			'Revision',
			'Site Visit & Client Meetings',
			'Exclusions',
			'Commercial Cost Breakup',
			'Billing & Payment Terms',
		]);
	});

	it('keeps Scope, Revision and the two commercial sections mandatory', () => {
		expect(
			quotationSections
				.filter((section) => !section.optional)
				.map((section) => section.id)
		).toEqual(['1', '14', '17', '18']);
	});

	it('defines six tables with fixed columns and contract keys', () => {
		const tables = quotationSections.flatMap((section) => {
			const block = section.blocks.find((item) => item.kind === 'table');
			return block && block.kind === 'table'
				? [{ id: section.id, columns: block.columns }]
				: [];
		});

		expect(tables.map((table) => table.id)).toEqual([
			'7',
			'8',
			'9',
			'11',
			'17',
			'18',
		]);
		expect(
			Object.fromEntries(
				tables.map((table) => [
					table.id,
					table.columns.map((column) => `${column.key}:${column.kind}`),
				])
			)
		).toEqual({
			'7': ['serial:serial', 'activity:text', 'amount:amount'],
			'8': ['requiredInput:text', 'responsibility:text'],
			'9': ['discipline:text', 'principalDeliverables:text'],
			'11': ['activity:text', 'duration:text'],
			'17': ['serial:serial', 'description:text', 'amount:amount'],
			'18': ['milestone:text', 'payment:percent'],
		});
	});

	it('uses the contract plain fields for duration, GST and payment terms', () => {
		const durationFields = quotationSections.find(
			(section) => section.id === '11'
		);
		const billingFields = quotationSections.find(
			(section) => section.id === '18'
		);

		expect(
			durationFields?.blocks.some(
				(block) => block.kind === 'text' && block.key === 'totalDuration'
			)
		).toBe(true);
		expect(
			billingFields?.blocks.some(
				(block) => block.kind === 'text' && block.key === 'gst'
			)
		).toBe(true);
	});
});

// ── Starting draft ──────────────────────────────────────────────────

describe('createQuotationContent', () => {
	it('prefills the title and leaves fields and tables blank', () => {
		const content = createQuotationContent('Proposal title');

		expect(content.projectTitle).toBe('Proposal title');
		expect(content.basis).toBe('');
		expect(Object.keys(content.sections)).toEqual(ALL_SECTION_IDS);

		for (const definition of quotationSections) {
			const section = content.sections[definition.id];
			expect(section.applicable).toBe(true);
			expect(section.rows).toEqual([]);
			const expectedFields = definition.blocks
				.filter((block) => block.kind !== 'table')
				.map((block) => block.key);
			expect(Object.keys(section.fields)).toEqual(expectedFields);
			expect(Object.values(section.fields).every((value) => value === '')).toBe(
				true
			);
		}
	});

	it('returns independent section maps on every call', () => {
		const first = createQuotationContent('One');
		const second = createQuotationContent('Two');
		first.sections['1'].fields.projectCoordination = '<p>Changed</p>';

		expect(second.sections['1'].fields.projectCoordination).toBe('');
	});
});

// ── Strict content schema ───────────────────────────────────────────

describe('quotationContentSchema', () => {
	it('accepts a blank draft so it can be saved before publication', () => {
		const result = quotationContentSchema.safeParse(
			createQuotationContent('Draft without content')
		);
		expect(result.success).toBe(true);
	});

	it('fills missing field keys without inventing values', () => {
		const content = createQuotationContent('Partial draft');
		content.sections['1'].fields = {};

		const parsed = quotationContentSchema.parse(content);
		expect(parsed.sections['1'].fields).toEqual({
			projectCoordination: '',
			processMechanical: '',
		});
	});

	it('rejects fields that are not part of a section', () => {
		const content = completeQuotation();
		Object.assign(content.sections['3'].fields, { rogue: 'not allowed' });

		expect(quotationContentSchema.safeParse(content).success).toBe(false);
	});

	it('rejects table columns that are not part of the fixed table', () => {
		const content = completeQuotation();
		Object.assign(content.sections['17'].rows[0], {
			unexpected: 'not allowed',
		});

		expect(quotationContentSchema.safeParse(content).success).toBe(false);
	});

	it('rejects unknown sections and top-level keys', () => {
		const withUnknownSection = completeQuotation();
		Object.assign(withUnknownSection.sections, { '19': {} });

		expect(quotationContentSchema.safeParse(withUnknownSection).success).toBe(
			false
		);
		expect(
			quotationContentSchema.safeParse({
				...completeQuotation(),
				rogue: true,
			}).success
		).toBe(false);
	});

	it('limits decimals on money and percentage cells', () => {
		const amountContent = completeQuotation();
		amountContent.sections['17'].rows[0].amount = '100.001';
		expect(quotationContentSchema.safeParse(amountContent).success).toBe(false);

		const percentContent = completeQuotation();
		percentContent.sections['18'].rows[0].payment = '33.333';
		expect(quotationContentSchema.safeParse(percentContent).success).toBe(
			false
		);
	});

	it('caps table rows and prose field size', () => {
		const rowsContent = completeQuotation();
		rowsContent.sections['18'].rows = Array.from({ length: 101 }, () => ({
			milestone: 'Milestone',
			payment: '0',
		}));
		expect(quotationContentSchema.safeParse(rowsContent).success).toBe(false);

		const proseContent = completeQuotation();
		proseContent.sections['1'].fields.projectCoordination = 'a'.repeat(50_001);
		expect(quotationContentSchema.safeParse(proseContent).success).toBe(false);
	});
});

// ── Publishing validation ───────────────────────────────────────────

describe('validateQuotationRevision — complete revisions', () => {
	it('accepts a complete revision with blank Revision notes', () => {
		const content = completeQuotation();

		expect(content.sections['14'].applicable).toBe(true);
		expect(content.sections['14'].fields.notes).toBe('');
		expect(validateQuotationRevision(content)).toEqual([]);
	});

	it('requires a proposal title', () => {
		const content = completeQuotation();
		content.projectTitle = '   ';

		const issues = validateQuotationRevision(content);
		expect(issuesFor(issues, null)).toHaveLength(1);
		expect(issuesFor(issues, null)[0].message).toContain('proposal title');
	});

	it('rejects a mandatory section marked Not applicable', () => {
		const content = completeQuotation();
		content.sections['17'].applicable = false;

		const issues = issuesFor(validateQuotationRevision(content), '17');
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain('cannot be marked Not applicable');
	});

	it('skips every check on optional sections marked Not applicable', () => {
		const content = completeQuotation();
		content.sections['3'].fields.civilStructural = '';
		content.sections['3'].rows = [{ nonsense: 'ignored' }];

		expect(validateQuotationRevision(content)).toEqual([]);
	});

	it('accepts active optional sections whose optional notes are blank', () => {
		const content = completeQuotation();
		content.sections['2'].applicable = true;
		content.sections['2'].fields.included =
			'<p>Piping layouts are included.</p>';
		content.sections['16'].applicable = true;
		content.sections['16'].fields.exclusions =
			'<p>Fire design is excluded.</p>';

		expect(validateQuotationRevision(content)).toEqual([]);
	});
});

describe('validateQuotationRevision — prose', () => {
	it('does not accept empty TipTap markup as meaningful prose', () => {
		for (const empty of [
			'<p></p>',
			'<p><br></p>',
			'<p>&nbsp;</p>',
			'<ul><li></li></ul>',
			'<p><strong> </strong></p>',
		]) {
			const content = completeQuotation();
			content.sections['1'].fields.projectCoordination = empty;

			const issues = issuesFor(validateQuotationRevision(content), '1');
			expect(issues).toHaveLength(1);
			expect(issues[0].message).toContain('Project Coordination');
		}
	});

	it('accepts sanitized prose with visible text', () => {
		const content = completeQuotation();
		content.sections['1'].fields.projectCoordination =
			'<p>Review the scheme &amp; available documents.</p>';

		expect(validateQuotationRevision(content)).toEqual([]);
	});

	it('requires required text fields when their section is active', () => {
		const content = completeQuotation();
		content.sections['13'].applicable = true;
		content.sections['13'].fields.validity = '   ';

		const issues = issuesFor(validateQuotationRevision(content), '13');
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain('quotation validity');
	});
});

describe('validateQuotationRevision — tables', () => {
	it('requires at least one complete licensing row', () => {
		const content = completeQuotation();
		content.sections['7'].applicable = true;
		content.sections['7'].fields.deliverables = '<p>Licensing dossier.</p>';

		const issues = issuesFor(validateQuotationRevision(content), '7');
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain('licensing activity');
	});

	it('flags a partially filled row and ignores a wholly blank trailing row', () => {
		const content = completeQuotation();
		content.sections['7'].applicable = true;
		content.sections['7'].fields.deliverables = '<p>Licensing dossier.</p>';
		content.sections['7'].rows = [
			{ serial: '1', activity: '', amount: '100000' },
		];

		const issues = issuesFor(validateQuotationRevision(content), '7');
		expect(issues.some((issue) => issue.message.includes('Row 1'))).toBe(true);

		content.sections['7'].rows = [
			{
				serial: '1',
				activity: 'Layout approval support',
				amount: '100000',
			},
			{ serial: '2', activity: '', amount: '' },
		];
		expect(validateQuotationRevision(content)).toEqual([]);
	});

	it('rejects non-positive licensing amounts', () => {
		const content = completeQuotation();
		activateLicensing(content, ['0']);

		const issues = issuesFor(validateQuotationRevision(content), '7');
		expect(
			issues.some((issue) => issue.message.includes('greater than zero'))
		).toBe(true);
	});

	it('allows Section 17 to have zero rows when licensing is the only fee', () => {
		const content = completeQuotation();
		activateLicensing(content);
		content.sections['17'].rows = [];

		expect(validateQuotationRevision(content)).toEqual([]);
	});

	it('requires a Section 17 fee when no licensing total exists', () => {
		const content = completeQuotation();
		content.sections['17'].rows = [];

		const issues = issuesFor(validateQuotationRevision(content), '17');
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain('fee row');
	});

	it('still flags an incomplete Section 17 row even when licensing exists', () => {
		const content = completeQuotation();
		activateLicensing(content);
		content.sections['17'].rows = [
			{ serial: '1', description: 'Fee without an amount', amount: '' },
		];

		const issues = issuesFor(validateQuotationRevision(content), '17');
		expect(issues.some((issue) => issue.message.includes('Row 1'))).toBe(true);
	});

	it('accepts payment milestones that sum to exactly 100 with 0.1 precision', () => {
		const content = completeQuotation();
		content.sections['18'].rows = [
			{ milestone: 'First', payment: '33.3' },
			{ milestone: 'Second', payment: '33.3' },
			{ milestone: 'Third', payment: '33.3' },
			{ milestone: 'Retention', payment: '0.1' },
		];

		expect(validateQuotationRevision(content)).toEqual([]);
	});

	it('rejects a milestone total other than 100%', () => {
		const content = completeQuotation();
		content.sections['18'].rows = [
			{ milestone: 'First', payment: '33.3' },
			{ milestone: 'Second', payment: '33.3' },
			{ milestone: 'Third', payment: '33.3' },
		];

		const issues = issuesFor(validateQuotationRevision(content), '18');
		expect(
			issues.some((issue) => issue.message.includes('currently 99.9%'))
		).toBe(true);
	});

	it('rejects missing, zero or over-100 payment percentages', () => {
		for (const payment of ['', '0', '100.01']) {
			const content = completeQuotation();
			content.sections['18'].rows = [
				{ milestone: 'Mobilisation', payment },
				{ milestone: 'Balance', payment: '100' },
			];

			const issues = issuesFor(validateQuotationRevision(content), '18');
			expect(issues.some((issue) => issue.message.includes('Row 1'))).toBe(
				true
			);
		}
	});

	it('requires a milestone row when the table is blank', () => {
		const content = completeQuotation();
		content.sections['18'].rows = [];

		const issues = issuesFor(validateQuotationRevision(content), '18');
		expect(
			issues.some((issue) =>
				issue.message.includes('complete payment milestone row')
			)
		).toBe(true);
	});

	it('requires complete rows in the other fixed tables', () => {
		const content = completeQuotation();
		content.sections['8'].applicable = true;

		const issues = issuesFor(validateQuotationRevision(content), '8');
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain('required input');
	});
});

// ── Totals ──────────────────────────────────────────────────────────

describe('getQuotationTotals', () => {
	it('calculates licensing from Section 7 only', () => {
		const content = completeQuotation();
		content.sections['17'].rows = [];
		activateLicensing(content);

		expect(getQuotationTotals(content)).toEqual({
			hasLicensing: true,
			licensingTotal: '₹5,50,000',
			professionalFees: '₹5,50,000',
			professionalFeesInWords: 'Rupees Five Lakh Fifty Thousand Only',
			milestoneTotal: '100%',
		});
	});

	it('adds licensing once to the manual Section 17 fees', () => {
		const content = completeQuotation();
		activateLicensing(content);

		const totals = getQuotationTotals(content);
		expect(totals.professionalFees).toBe('₹12,50,000');
		expect(totals.professionalFeesInWords).toBe(
			'Rupees Twelve Lakh Fifty Thousand Only'
		);
		expect(totals.professionalFees).not.toBe('₹18,00,000');
	});

	it('ignores Section 7 rows when that optional section is Not applicable', () => {
		const content = completeQuotation();
		activateLicensing(content);
		content.sections['7'].applicable = false;

		const totals = getQuotationTotals(content);
		expect(totals.hasLicensing).toBe(false);
		expect(totals.licensingTotal).toBe('₹0');
		expect(totals.professionalFees).toBe('₹7,00,000');
		expect(totals.professionalFeesInWords).toBe('Rupees Seven Lakh Only');
	});

	it('uses Indian grouping and paise words', () => {
		const content = completeQuotation();
		content.sections['17'].rows = [
			{ serial: '1', description: 'Engineering fee', amount: '1000.50' },
		];

		const totals = getQuotationTotals(content);
		expect(totals.professionalFees).toBe('₹1,000.50');
		expect(totals.professionalFeesInWords).toBe(
			'Rupees One Thousand and Fifty Paise Only'
		);
	});

	it('adds money without floating-point drift', () => {
		const content = completeQuotation();
		content.sections['17'].rows = [
			{ serial: '1', description: 'First fee', amount: '0.10' },
			{ serial: '2', description: 'Second fee', amount: '0.20' },
		];

		const totals = getQuotationTotals(content);
		expect(totals.professionalFees).toBe('₹0.30');
		expect(totals.professionalFeesInWords).toBe(
			'Rupees Zero and Thirty Paise Only'
		);
	});

	it('reports the exact milestone percentage total', () => {
		const content = completeQuotation();
		content.sections['18'].rows = [
			{ milestone: 'First', payment: '33.3' },
			{ milestone: 'Second', payment: '33.3' },
			{ milestone: 'Third', payment: '33.3' },
		];

		expect(getQuotationTotals(content).milestoneTotal).toBe('99.9%');
	});
});

// ── Revision labels ─────────────────────────────────────────────────

describe('formatQuotationRevision', () => {
	it('formats zero-padded revision labels', () => {
		expect(formatQuotationRevision(0)).toBe('Rev-00');
		expect(formatQuotationRevision(1)).toBe('Rev-01');
		expect(formatQuotationRevision(9)).toBe('Rev-09');
		expect(formatQuotationRevision(10)).toBe('Rev-10');
		expect(formatQuotationRevision(100)).toBe('Rev-100');
	});

	it('rejects negative and fractional revision numbers', () => {
		expect(() => formatQuotationRevision(-1)).toThrow(RangeError);
		expect(() => formatQuotationRevision(1.5)).toThrow(RangeError);
	});
});
