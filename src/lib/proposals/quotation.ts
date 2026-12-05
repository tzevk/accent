import Decimal from 'decimal.js';
import { z } from 'zod';

export type QuotationSectionId =
	| '1'
	| '2'
	| '3'
	| '4'
	| '5'
	| '6'
	| '7'
	| '8'
	| '9'
	| '10'
	| '11'
	| '12'
	| '13'
	| '14'
	| '15'
	| '16'
	| '17'
	| '18';

export type QuotationColumnKind = 'serial' | 'text' | 'amount' | 'percent';

export type QuotationBlock =
	| {
			kind: 'prose' | 'text';
			key: string;
			label: string;
			heading?: string;
	  }
	| {
			kind: 'table';
			columns: readonly {
				key: string;
				label: string;
				kind: QuotationColumnKind;
			}[];
	  };

export type QuotationSectionDefinition = {
	id: QuotationSectionId;
	title: string;
	optional: boolean;
	blocks: readonly QuotationBlock[];
};

export interface QuotationSectionContent {
	applicable: boolean;
	fields: Record<string, string>;
	rows: Record<string, string>[];
}

export interface QuotationContent {
	projectTitle: string;
	basis: string;
	sections: Record<QuotationSectionId, QuotationSectionContent>;
}

export interface QuotationValidationIssue {
	sectionId: QuotationSectionId | null;
	message: string;
}

export interface QuotationTotals {
	hasLicensing: boolean;
	licensingTotal: string;
	professionalFees: string;
	professionalFeesInWords: string;
	milestoneTotal: string;
}

/**
 * The printed quotation's fixed section order. Titles, optionality and the
 * six table shapes are shared by the editor, the validator and the document
 * renderer; changing either side alone would make saved revisions render
 * differently from how they were reviewed.
 */
export const quotationSections = [
	{
		id: '1',
		title: 'Scope of Work',
		optional: false,
		blocks: [
			{
				kind: 'prose',
				key: 'projectCoordination',
				label: 'A. Project Coordination & Site Data Collection',
				heading: 'A. Project Coordination & Site Data Collection',
			},
			{
				kind: 'prose',
				key: 'processMechanical',
				label: 'B. Process & Mechanical Engineering',
				heading: 'B. Process & Mechanical Engineering',
			},
		],
	},
	{
		id: '2',
		title: 'Piping & Layout Engineering',
		optional: true,
		blocks: [
			{
				kind: 'prose',
				key: 'included',
				label: 'Included Scope',
				heading: 'Included Scope',
			},
			{
				kind: 'prose',
				key: 'exclusions',
				label: 'Exclusions',
				heading: 'Exclusions',
			},
		],
	},
	{
		id: '3',
		title: 'Civil, Structural & Architectural Engineering',
		optional: true,
		blocks: [
			{
				kind: 'prose',
				key: 'civilStructural',
				label: 'Civil/Structural',
				heading: 'Civil/Structural',
			},
			{
				kind: 'prose',
				key: 'architectural',
				label: 'Architectural',
				heading: 'Architectural',
			},
			{ kind: 'prose', key: 'note', label: 'Note' },
		],
	},
	{
		id: '4',
		title: 'Instrumentation & Control Engineering',
		optional: true,
		blocks: [
			{ kind: 'prose', key: 'scope', label: 'Scope', heading: 'Scope' },
			{ kind: 'prose', key: 'note', label: 'Note' },
		],
	},
	{
		id: '5',
		title: 'Firefighting Interface — SPACE ALLOCATION ONLY',
		optional: true,
		blocks: [
			{
				kind: 'prose',
				key: 'included',
				label: 'Included',
				heading: 'Included',
			},
			{
				kind: 'prose',
				key: 'notIncluded',
				label: 'Not Included',
				heading: 'Not Included',
			},
		],
	},
	{
		id: '6',
		title: 'Electrical Interface — SPACE ALLOCATION ONLY',
		optional: true,
		blocks: [
			{
				kind: 'prose',
				key: 'included',
				label: 'Included',
				heading: 'Included',
			},
			{
				kind: 'prose',
				key: 'excluded',
				label: 'Excluded',
				heading: 'Excluded',
			},
		],
	},
	{
		id: '7',
		title: 'PESO / Statutory Licensing Scope',
		optional: true,
		blocks: [
			{
				kind: 'table',
				columns: [
					{ key: 'serial', label: 'Sr. No.', kind: 'serial' },
					{
						key: 'activity',
						label: 'Licensing Activity',
						kind: 'text',
					},
					{ key: 'amount', label: 'Amount', kind: 'amount' },
				],
			},
			{
				kind: 'prose',
				key: 'deliverables',
				label: 'Licensing Deliverables',
				heading: 'Licensing Deliverables',
			},
			{ kind: 'prose', key: 'note', label: 'Note' },
		],
	},
	{
		id: '8',
		title: 'Inputs Required from Client',
		optional: true,
		blocks: [
			{
				kind: 'table',
				columns: [
					{
						key: 'requiredInput',
						label: 'Required Input',
						kind: 'text',
					},
					{
						key: 'responsibility',
						label: 'Responsibility',
						kind: 'text',
					},
				],
			},
		],
	},
	{
		id: '9',
		title: 'Deliverables',
		optional: true,
		blocks: [
			{
				kind: 'table',
				columns: [
					{ key: 'discipline', label: 'Discipline', kind: 'text' },
					{
						key: 'principalDeliverables',
						label: 'Principal Deliverables',
						kind: 'text',
					},
				],
			},
			{
				kind: 'prose',
				key: 'note',
				label: 'Specifically Not Deliverables',
			},
		],
	},
	{
		id: '10',
		title: 'Software',
		optional: true,
		blocks: [
			{
				kind: 'prose',
				key: 'software',
				label: 'Software',
				heading: 'Software',
			},
			{ kind: 'prose', key: 'note', label: 'Not Included' },
		],
	},
	{
		id: '11',
		title: 'Duration',
		optional: true,
		blocks: [
			{ kind: 'text', key: 'totalDuration', label: 'Total Duration' },
			{
				kind: 'table',
				columns: [
					{ key: 'activity', label: 'Activity', kind: 'text' },
					{ key: 'duration', label: 'Duration', kind: 'text' },
				],
			},
			{ kind: 'prose', key: 'note', label: 'Note' },
		],
	},
	{
		id: '12',
		title: 'Mode of Delivery',
		optional: true,
		blocks: [
			{
				kind: 'prose',
				key: 'hybrid',
				label: 'Hybrid Execution',
				heading: 'Hybrid Execution',
			},
		],
	},
	{
		id: '13',
		title: 'Quotation Validity',
		optional: true,
		blocks: [{ kind: 'text', key: 'validity', label: 'Quotation Validity' }],
	},
	{
		id: '14',
		title: 'Revision',
		optional: false,
		blocks: [{ kind: 'prose', key: 'notes', label: 'Revision Notes' }],
	},
	{
		id: '15',
		title: 'Site Visit & Client Meetings',
		optional: true,
		blocks: [
			{
				kind: 'prose',
				key: 'included',
				label: 'Included',
				heading: 'Included',
			},
			{ kind: 'prose', key: 'note', label: 'Note' },
		],
	},
	{
		id: '16',
		title: 'Exclusions',
		optional: true,
		blocks: [
			{
				kind: 'prose',
				key: 'exclusions',
				label: 'Excluded Scope',
				heading: 'Excluded Scope',
			},
			{ kind: 'prose', key: 'note', label: 'Note' },
		],
	},
	{
		id: '17',
		title: 'Commercial Cost Breakup',
		optional: false,
		blocks: [
			{
				kind: 'table',
				columns: [
					{ key: 'serial', label: 'Sr. No.', kind: 'serial' },
					{ key: 'description', label: 'Description', kind: 'text' },
					{ key: 'amount', label: 'Amount', kind: 'amount' },
				],
			},
		],
	},
	{
		id: '18',
		title: 'Billing & Payment Terms',
		optional: false,
		blocks: [
			{
				kind: 'table',
				columns: [
					{ key: 'milestone', label: 'Milestone', kind: 'text' },
					{ key: 'payment', label: 'Payment', kind: 'percent' },
				],
			},
			{ kind: 'text', key: 'paymentTerms', label: 'Payment Terms' },
			{ kind: 'text', key: 'gst', label: 'GST' },
		],
	},
] as const satisfies readonly QuotationSectionDefinition[];

/**
 * Notes and trailing footnotes. They enrich a section when filled in but do
 * not make an otherwise complete section incomplete. Section 14's note is
 * optional because the generated revision number already conveys its purpose.
 */
const OPTIONAL_FIELD_KEYS: Partial<
	Record<QuotationSectionId, readonly string[]>
> = {
	'2': ['exclusions'],
	'3': ['note'],
	'4': ['note'],
	'7': ['note'],
	'9': ['note'],
	'10': ['note'],
	'11': ['note'],
	'14': ['notes'],
	'15': ['note'],
	'16': ['note'],
	'18': ['paymentTerms', 'gst'],
};

const TABLE_ROW_LABELS: Partial<Record<QuotationSectionId, string>> = {
	'7': 'licensing activity',
	'8': 'required input',
	'9': 'deliverable',
	'11': 'duration activity',
	'17': 'commercial fee',
	'18': 'payment milestone',
};

const MAX_TITLE_LENGTH = 300;
const MAX_BASIS_LENGTH = 2_000;
const MAX_PROSE_LENGTH = 50_000;
const MAX_TEXT_LENGTH = 2_000;
const MAX_ROW_CELL_LENGTH = 2_000;
const MAX_SERIAL_LENGTH = 12;
const MAX_AMOUNT_LENGTH = 20;
const MAX_PERCENT_LENGTH = 10;
const MAX_ROWS = 100;

const MONEY_TEXT = /^[+-]?(?:\d{1,15}(?:\.\d{1,2})?|\.\d{1,2})$/;
const PERCENT_TEXT = /^[+-]?(?:\d{1,3}(?:\.\d{1,2})?|\.\d{1,2})$/;

/** Parsed money, or null when the cell is empty/non-numeric. */
function parseMoney(value: string | undefined | null): Decimal | null {
	if (typeof value !== 'string') return null;
	const text = value
		.trim()
		.replace(/^(?:₹|Rs\.?|INR)\s*/i, '')
		.replace(/,/g, '')
		.trim();
	if (!text || !MONEY_TEXT.test(text)) return null;
	try {
		return new Decimal(text);
	} catch {
		return null;
	}
}

/** Parsed percentage, or null when the cell is empty/non-numeric. */
function parsePercent(value: string | undefined | null): Decimal | null {
	if (typeof value !== 'string') return null;
	const text = value.trim().replace(/%$/, '').replace(/,/g, '').trim();
	if (!text || !PERCENT_TEXT.test(text)) return null;
	try {
		return new Decimal(text);
	} catch {
		return null;
	}
}

const groupIndianDigits = (digits: string): string => {
	const lastThree = digits.slice(-3);
	const rest = digits.slice(0, -3);
	const groupedRest = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',');
	return groupedRest ? `${groupedRest},${lastThree}` : lastThree;
};

/** Display-ready INR text with Indian grouping and paise only when present. */
function formatIndianMoney(value: Decimal): string {
	const rounded = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
	const fixed = rounded.toFixed(2);
	const [whole, fraction] = fixed.split('.');
	const negative = whole.startsWith('-');
	const digits = negative ? whole.slice(1) : whole;
	const sign = negative ? '-' : '';
	return `₹${sign}${groupIndianDigits(digits)}${
		fraction === '00' ? '' : `.${fraction}`
	}`;
}

function formatPercent(value: Decimal): string {
	const fixed = value
		.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
		.toFixed(2)
		.replace(/\.?0+$/, '');
	return `${fixed || '0'}%`;
}

function getSection(
	content: QuotationContent,
	id: QuotationSectionId
): QuotationSectionContent | undefined {
	return content.sections?.[id];
}

function sumSectionAmount(
	section: QuotationSectionContent | undefined
): Decimal {
	let total = new Decimal(0);
	for (const row of section?.rows ?? []) {
		total = total.plus(parseMoney(row?.amount) ?? 0);
	}
	return total;
}

function getLicensingTotal(content: QuotationContent): Decimal {
	const licensing = getSection(content, '7');
	if (!licensing?.applicable) return new Decimal(0);
	return sumSectionAmount(licensing);
}

function getMilestoneTotal(content: QuotationContent): Decimal {
	let total = new Decimal(0);
	for (const row of getSection(content, '18')?.rows ?? []) {
		total = total.plus(parsePercent(row?.payment) ?? 0);
	}
	return total;
}

const UNDER_TWENTY = [
	'Zero',
	'One',
	'Two',
	'Three',
	'Four',
	'Five',
	'Six',
	'Seven',
	'Eight',
	'Nine',
	'Ten',
	'Eleven',
	'Twelve',
	'Thirteen',
	'Fourteen',
	'Fifteen',
	'Sixteen',
	'Seventeen',
	'Eighteen',
	'Nineteen',
];

const TENS = [
	'',
	'',
	'Twenty',
	'Thirty',
	'Forty',
	'Fifty',
	'Sixty',
	'Seventy',
	'Eighty',
	'Ninety',
];

const INDIAN_GROUP_NAMES = [
	'',
	'Thousand',
	'Lakh',
	'Crore',
	'Arab',
	'Kharab',
	'Neel',
	'Padma',
	'Shankh',
];

function groupToWords(value: number): string {
	if (value === 0) return '';
	if (value < 20) return UNDER_TWENTY[value];
	if (value < 100) {
		const remainder = value % 10;
		return `${TENS[Math.floor(value / 10)]}${
			remainder ? ` ${UNDER_TWENTY[remainder]}` : ''
		}`;
	}
	const remainder = value % 100;
	return `${UNDER_TWENTY[Math.floor(value / 100)]} Hundred${
		remainder ? ` ${groupToWords(remainder)}` : ''
	}`;
}

function indianIntegerToWords(digits: string): string {
	const withoutLeadingZeros = digits.replace(/^0+(?=\d)/, '');
	if (withoutLeadingZeros === '0') return 'Zero';

	const groups: number[] = [];
	let remaining = withoutLeadingZeros;
	groups.push(Number(remaining.slice(-3)));
	remaining = remaining.slice(0, -3);
	while (remaining) {
		groups.push(Number(remaining.slice(-2)));
		remaining = remaining.slice(0, -2);
	}

	const words: string[] = [];
	for (let index = groups.length - 1; index >= 0; index -= 1) {
		const group = groups[index];
		if (group === 0) continue;
		const name = INDIAN_GROUP_NAMES[index] ?? 'Crore';
		words.push(`${groupToWords(group)}${name ? ` ${name}` : ''}`);
	}
	return words.join(' ');
}

/** Indian-system rupees and paise words, e.g. "Rupees Twelve Lakh Fifty Thousand Only". */
function amountInWords(value: Decimal): string {
	const rounded = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
	const negative = rounded.isNegative();
	const absolute = rounded.abs();
	const [rupeesText, paiseText] = absolute.toFixed(2).split('.');
	const paise = Number(paiseText);
	const words = [`Rupees ${indianIntegerToWords(rupeesText)}`];
	if (paise > 0) words.push(`and ${groupToWords(paise)} Paise`);
	return `${negative ? 'Minus ' : ''}${words.join(' ')} Only`;
}

/**
 * The editor's starting point: the proposal title is carried forward, every
 * section is active, and every field/table is blank. Optional sections become
 * explicit `applicable: false` only when the author marks them Not applicable.
 */
export function createQuotationContent(
	proposalTitle: string
): QuotationContent {
	const sections = {} as Record<QuotationSectionId, QuotationSectionContent>;

	for (const definition of quotationSections) {
		const fields: Record<string, string> = {};
		for (const block of definition.blocks) {
			if (block.kind !== 'table') fields[block.key] = '';
		}
		sections[definition.id] = {
			applicable: true,
			fields,
			rows: [],
		};
	}

	return {
		projectTitle: proposalTitle,
		basis: '',
		sections,
	};
}

export function formatQuotationRevision(number: number): string {
	if (!Number.isInteger(number) || number < 0) {
		throw new RangeError(
			'Quotation revision number must be a non-negative integer.'
		);
	}
	return `Rev-${String(number).padStart(2, '0')}`;
}

/**
 * Revision totals. Licensing is derived from Section 7 only; Section 17 holds
 * the manual fee lines and never stores a duplicate licensing total. GST is a
 * text term (e.g. "Extra as applicable"), so it is not added to these figures.
 */
export function getQuotationTotals(content: QuotationContent): QuotationTotals {
	const licensing = getLicensingTotal(content);
	const professionalFees = sumSectionAmount(getSection(content, '17')).plus(
		licensing
	);
	const milestoneTotal = getMilestoneTotal(content);

	return {
		hasLicensing: licensing.greaterThan(0),
		licensingTotal: formatIndianMoney(licensing),
		professionalFees: formatIndianMoney(professionalFees),
		professionalFeesInWords: amountInWords(professionalFees),
		milestoneTotal: formatPercent(milestoneTotal),
	};
}

const NAMED_ENTITIES: Record<string, string> = {
	nbsp: ' ',
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	ndash: '–',
	mdash: '—',
	hellip: '…',
	lsquo: '‘',
	rsquo: '’',
	ldquo: '“',
	rdquo: '”',
};

function codePointText(value: string, radix: number): string {
	const code = Number.parseInt(value, radix);
	return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
		? String.fromCodePoint(code)
		: ' ';
}

function decodeEntities(value: string): string {
	return value
		.replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => codePointText(hex, 16))
		.replace(/&#(\d+);/g, (_, decimal: string) => codePointText(decimal, 10))
		.replace(
			/&([a-z][a-z0-9]+);/gi,
			(match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match
		);
}

/** Text a reader would see; empty TipTap scaffolding reduces to whitespace. */
function htmlToText(value: string): string {
	return decodeEntities(
		value
			.replace(/<!--[\s\S]*?-->/g, ' ')
			.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
			.replace(/<br\s*\/?>/gi, ' ')
			.replace(/<[^>]*>/g, ' ')
	).replace(/\s+/g, ' ');
}

function hasMeaningfulProse(value: string): boolean {
	return /[0-9A-Za-z\u00c0-\u024f\u0370-\u06ff\u0750-\u077f\u0900-\u0dff\u0e00-\u0eff\u10a0-\u1fff\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]/.test(
		htmlToText(value)
	);
}

/**
 * Publishing validation. The content schema accepts incomplete drafts, so
 * this is the gate that turns a draft into a durable numbered revision.
 */
export function validateQuotationRevision(
	content: QuotationContent
): QuotationValidationIssue[] {
	const issues: QuotationValidationIssue[] = [];

	if (!content.projectTitle?.trim()) {
		issues.push({
			sectionId: null,
			message: 'Enter the proposal title.',
		});
	}

	for (const definition of quotationSections) {
		const section = getSection(content, definition.id);
		if (!section) {
			issues.push({
				sectionId: definition.id,
				message: 'This section is missing.',
			});
			continue;
		}

		if (!section.applicable) {
			if (!definition.optional) {
				issues.push({
					sectionId: definition.id,
					message:
						'This section is required and cannot be marked Not applicable.',
				});
			}
			continue;
		}

		for (const block of definition.blocks) {
			if (block.kind === 'table') continue;
			if (OPTIONAL_FIELD_KEYS[definition.id]?.includes(block.key)) continue;

			const value = section.fields?.[block.key] ?? '';
			if (block.kind === 'prose') {
				if (!hasMeaningfulProse(value)) {
					issues.push({
						sectionId: definition.id,
						message: `Add content for “${block.label}”.`,
					});
				}
			} else if (!value.trim()) {
				issues.push({
					sectionId: definition.id,
					message: `Enter ${block.label.toLowerCase()}.`,
				});
			}
		}

		const table = definition.blocks.find((block) => block.kind === 'table');
		if (!table || table.kind !== 'table') continue;

		const rows = section.rows ?? [];
		let completeRows = 0;

		for (let index = 0; index < rows.length; index += 1) {
			const row = rows[index] ?? {};
			const requiredColumns = table.columns.filter(
				(column) => column.kind !== 'serial'
			);
			if (requiredColumns.every((column) => !(row[column.key] ?? '').trim())) {
				continue;
			}

			let complete = true;
			for (const column of requiredColumns) {
				const value = (row[column.key] ?? '').trim();
				if (column.kind === 'text') {
					if (!value) {
						issues.push({
							sectionId: definition.id,
							message: `Row ${index + 1}: enter ${column.label.toLowerCase()}.`,
						});
						complete = false;
					}
					continue;
				}

				if (column.kind === 'amount') {
					const amount = parseMoney(value);
					if (!amount || amount.lessThanOrEqualTo(0)) {
						issues.push({
							sectionId: definition.id,
							message: `Row ${index + 1}: enter a valid amount greater than zero.`,
						});
						complete = false;
					}
					continue;
				}

				const percent = parsePercent(value);
				if (
					!percent ||
					percent.lessThanOrEqualTo(0) ||
					percent.greaterThan(100)
				) {
					issues.push({
						sectionId: definition.id,
						message: `Row ${index + 1}: enter a payment percentage greater than 0 and no more than 100.`,
					});
					complete = false;
				}
			}

			if (complete) completeRows += 1;
		}

		if (definition.id === '17') {
			if (completeRows === 0 && getLicensingTotal(content).isZero()) {
				issues.push({
					sectionId: definition.id,
					message:
						'Add at least one fee row, or include the licensing package in Section 7.',
				});
			}
			continue;
		}

		if (completeRows === 0) {
			issues.push({
				sectionId: definition.id,
				message: `Add at least one complete ${TABLE_ROW_LABELS[definition.id] ?? 'table'} row.`,
			});
		}

		if (definition.id === '18') {
			const milestoneTotal = getMilestoneTotal(content);
			if (!milestoneTotal.equals(100)) {
				issues.push({
					sectionId: definition.id,
					message: `Payment milestones must total 100% (currently ${formatPercent(
						milestoneTotal
					)}).`,
				});
			}
		}
	}

	return issues;
}

const amountCellSchema = z
	.string()
	.max(MAX_AMOUNT_LENGTH)
	.refine(
		(value) => value.trim() === '' || parseMoney(value) !== null,
		'Enter a valid amount with at most two decimal places.'
	)
	.default('');

const percentCellSchema = z
	.string()
	.max(MAX_PERCENT_LENGTH)
	.refine(
		(value) => value.trim() === '' || parsePercent(value) !== null,
		'Enter a valid percentage with at most two decimal places.'
	)
	.default('');

const textCellSchema = z.string().max(MAX_ROW_CELL_LENGTH).default('');

const serialCellSchema = z.string().max(MAX_SERIAL_LENGTH).default('');

function buildSectionSchema(
	definition: QuotationSectionDefinition
): z.ZodType<QuotationSectionContent> {
	const fieldShape: Record<string, z.ZodTypeAny> = {};
	for (const block of definition.blocks) {
		if (block.kind === 'table') continue;
		fieldShape[block.key] = z
			.string()
			.max(block.kind === 'prose' ? MAX_PROSE_LENGTH : MAX_TEXT_LENGTH)
			.default('');
	}

	const table = definition.blocks.find(
		(block): block is Extract<QuotationBlock, { kind: 'table' }> =>
			block.kind === 'table'
	);
	const rowShape: Record<string, z.ZodTypeAny> = {};
	for (const column of table?.columns ?? []) {
		rowShape[column.key] =
			column.kind === 'amount'
				? amountCellSchema
				: column.kind === 'percent'
					? percentCellSchema
					: column.kind === 'serial'
						? serialCellSchema
						: textCellSchema;
	}

	const rowsSchema = table
		? z.array(z.strictObject(rowShape)).max(MAX_ROWS).default([])
		: z.array(z.never()).max(0).default([]);

	const schema = z.strictObject({
		applicable: z.boolean(),
		fields: z.preprocess((value) => value ?? {}, z.strictObject(fieldShape)),
		rows: rowsSchema,
	});

	return schema as unknown as z.ZodType<QuotationSectionContent>;
}

const sectionShape: Record<string, z.ZodTypeAny> = {};
for (const definition of quotationSections) {
	sectionShape[definition.id] = buildSectionSchema(definition);
}

export const quotationContentSchema = z.strictObject({
	projectTitle: z.string().max(MAX_TITLE_LENGTH).default(''),
	basis: z.string().max(MAX_BASIS_LENGTH).default(''),
	sections: z.strictObject(sectionShape),
}) as unknown as z.ZodType<QuotationContent>;
