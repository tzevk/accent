const ONES = [
	'',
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

function belowThousand(value: number): string {
	if (value === 0) return '';
	if (value < 20) return ONES[value];
	if (value < 100) {
		const tens = TENS[Math.floor(value / 10)];
		const ones = ONES[value % 10];
		return ones ? `${tens} ${ones}` : tens;
	}
	const hundred = `${ONES[Math.floor(value / 100)]} Hundred`;
	const remainder = value % 100;
	return remainder > 0 ? `${hundred} ${belowThousand(remainder)}` : hundred;
}

/**
 * Convert a non-negative integer to Indian-numbering words.
 * Crore counts recurse, so totals above 999 crore stay readable.
 */
function indianIntegerWords(value: number): string {
	if (value >= 10_000_000) {
		const crore = Math.floor(value / 10_000_000);
		const remainder = value % 10_000_000;
		const croreWords = `${indianIntegerWords(crore)} Crore`;
		return remainder > 0
			? `${croreWords} ${indianIntegerWords(remainder)}`
			: croreWords;
	}

	const parts: string[] = [];
	let remaining = value;

	if (remaining >= 100_000) {
		parts.push(`${belowThousand(Math.floor(remaining / 100_000))} Lakh`);
		remaining %= 100_000;
	}
	if (remaining >= 1_000) {
		parts.push(`${belowThousand(Math.floor(remaining / 1_000))} Thousand`);
		remaining %= 1_000;
	}
	if (remaining >= 100) {
		parts.push(`${belowThousand(Math.floor(remaining / 100))} Hundred`);
		remaining %= 100;
	}
	if (remaining > 0) {
		parts.push(belowThousand(remaining));
	}

	return parts.join(' ');
}

/** Indian-numbering currency words for a voucher amount, including paise. */
export function numberToWords(amount: number): string {
	if (!Number.isFinite(amount) || amount < 0) return '';

	const totalPaise = Math.round(amount * 100);
	if (totalPaise === 0) return 'Zero';

	const wholePart = Math.floor(totalPaise / 100);
	const decimalPart = totalPaise - wholePart * 100;
	const wholeWords = wholePart > 0 ? indianIntegerWords(wholePart) : 'Zero';

	let result = `${wholeWords} ${wholePart === 1 ? 'Rupee' : 'Rupees'}`;

	if (decimalPart > 0) {
		result += ` and ${indianIntegerWords(decimalPart)} Paise`;
	}

	return `${result} Only`;
}
