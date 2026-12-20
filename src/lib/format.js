const currencyFormatter = new Intl.NumberFormat('en-IN', {
	style: 'currency',
	currency: 'INR',
	minimumFractionDigits: 2,
	maximumFractionDigits: 2,
});

const numberFormatter = new Intl.NumberFormat('en-IN', {
	minimumFractionDigits: 2,
	maximumFractionDigits: 2,
});

/** One Intl formatter per currency code, built on first use. */
const currencyFormatters = new Map();

const dateFormatter = new Intl.DateTimeFormat('en-IN', {
	day: '2-digit',
	month: 'short',
	year: 'numeric',
});

const dateTimeFormatter = new Intl.DateTimeFormat('en-IN', {
	day: '2-digit',
	month: 'short',
	year: 'numeric',
	hour: '2-digit',
	minute: '2-digit',
});

const zonedDateFormatters = new Map();
const zonedDateTimeFormatters = new Map();

function dateFormatterIn(timeZone) {
	if (!timeZone) return dateFormatter;
	let formatter = zonedDateFormatters.get(timeZone);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat('en-IN', {
			day: '2-digit',
			month: 'short',
			year: 'numeric',
			timeZone,
		});
		zonedDateFormatters.set(timeZone, formatter);
	}
	return formatter;
}

function dateTimeFormatterIn(timeZone, hourCycle) {
	if (!timeZone && !hourCycle) return dateTimeFormatter;
	const key = `${timeZone || ''}:${hourCycle || ''}`;
	let formatter = zonedDateTimeFormatters.get(key);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat('en-IN', {
			day: '2-digit',
			month: 'short',
			year: 'numeric',
			hour: '2-digit',
			minute: '2-digit',
			...(timeZone ? { timeZone } : {}),
			...(hourCycle ? { hourCycle } : {}),
		});
		zonedDateTimeFormatters.set(key, formatter);
	}
	return formatter;
}

const monthFormatter = new Intl.DateTimeFormat('en-IN', {
	month: 'long',
	year: 'numeric',
});

export function formatCurrency(value) {
	if (value === null || value === undefined || value === '') return '—';
	const n = typeof value === 'string' ? parseFloat(value) : value;
	if (Number.isNaN(n)) return '—';
	return currencyFormatter.format(n);
}

export function formatNumber(value) {
	if (value === null || value === undefined || value === '') return '—';
	const n = typeof value === 'string' ? parseFloat(value) : value;
	if (Number.isNaN(n)) return '—';
	return numberFormatter.format(n);
}

/**
 * Money in the currency it was recorded in. The expenditure reconciliation
 * keeps currencies apart, so it cannot print every figure with the INR
 * formatter; an unrecognised code falls back to a plain decimal with the code
 * in front, never to a wrong currency symbol.
 */
export function formatCurrencyIn(value, currency) {
	if (value === null || value === undefined || value === '') return '—';
	const n = typeof value === 'string' ? parseFloat(value) : value;
	if (Number.isNaN(n)) return '—';
	const code = currency || 'INR';
	let formatter = currencyFormatters.get(code);
	if (!formatter) {
		try {
			formatter = new Intl.NumberFormat('en-IN', {
				style: 'currency',
				currency: code,
				minimumFractionDigits: 2,
				maximumFractionDigits: 2,
			});
		} catch {
			formatter = null;
		}
		currencyFormatters.set(code, formatter);
	}
	return formatter
		? formatter.format(n)
		: `${code} ${numberFormatter.format(n)}`;
}

export function formatDate(value, options = {}) {
	if (!value) return '—';
	const d = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(d.getTime())) return '—';
	return dateFormatterIn(options.timeZone).format(d);
}

export function formatDateTime(value, options = {}) {
	if (!value) return '—';
	const d = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(d.getTime())) return '—';
	return dateTimeFormatterIn(options.timeZone, options.hourCycle).format(d);
}

const dateNumericFormatter = new Intl.DateTimeFormat('en-IN', {
	day: '2-digit',
	month: '2-digit',
	year: 'numeric',
});

const dateTimeNumericFormatter = new Intl.DateTimeFormat('en-IN', {
	day: '2-digit',
	month: '2-digit',
	year: 'numeric',
	hour: '2-digit',
	minute: '2-digit',
	hour12: true,
});

function numericDateParts(formatter, date) {
	const parts = {};
	for (const part of formatter.formatToParts(date)) {
		parts[part.type] = part.value;
	}
	return parts;
}

/**
 * dd/mm/yyyy for documents and surfaces that use day-first numeric dates.
 */
export function formatDateNumeric(value) {
	if (!value) return '—';
	const d = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(d.getTime())) return '—';
	const { day, month, year } = numericDateParts(dateNumericFormatter, d);
	return `${day}/${month}/${year}`;
}

/**
 * dd/mm/yyyy, hh:mm am/pm for timestamps shown beside day-first dates.
 */
export function formatDateTimeNumeric(value) {
	if (!value) return '—';
	const d = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(d.getTime())) return '—';
	const { day, month, year, hour, minute, dayPeriod } = numericDateParts(
		dateTimeNumericFormatter,
		d
	);
	return `${day}/${month}/${year}, ${hour}:${minute} ${dayPeriod}`;
}

export function formatMonth(value) {
	if (!value) return '—';
	const d = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(d.getTime())) return '—';
	return monthFormatter.format(d);
}

export function formatDateInput(value) {
	if (!value) return '';
	const d = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(d.getTime())) return '';
	return d.toISOString().slice(0, 10);
}
