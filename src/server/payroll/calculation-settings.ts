import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { z } from 'zod';
import { R } from '@/lib/money';
import type { PayrollSettingsEvidence } from './calculation-inputs';

/**
 * Effective-dated, versioned Frappe payroll calculation settings for Accent
 * (#501, ADR-0040), persisted in the separate `payroll_calculation_settings`
 * table. These are the leave/attendance mode, holiday treatment, half-day
 * fraction, unmarked-attendance handling, and rounding method the pure
 * calculation requires.
 *
 * Nothing here supplies a default: no row seeded by migration, no nearest-row
 * fallback, and no overlap winner. A missing covering row is `missing`, two
 * covering rows are `ambiguous`, and a malformed covering row is `invalid`
 * with its raw candidate preserved for the builder's field blockers. A row
 * whose own dates are malformed cannot prove whether it covers the date, so
 * it also fails closed as `invalid`; malformed fields on rows outside the
 * requested date do not affect that date's resolution.
 */

export type StoredPayrollCalculationSettingsRow = Readonly<{
	id: number;
	version: number;
	effectiveFrom: string | null;
	effectiveTo: string | null;
	payrollBasedOn: unknown;
	includeHolidaysInTotalWorkingDays: unknown;
	considerMarkedAttendanceOnHolidays: unknown;
	considerUnmarkedAttendanceAs: unknown;
	dailyWagesFractionForHalfDay: unknown;
	rounding: unknown;
}>;

export type PayrollCalculationSettingsProvenance = Readonly<{
	id: number;
	version: number;
	effectiveFrom: string;
	effectiveTo: string | null;
}>;

export type PayrollCalculationSettingsResolution =
	| Readonly<{
			kind: 'found';
			settings: PayrollSettingsEvidence;
			provenance: PayrollCalculationSettingsProvenance;
	  }>
	| Readonly<{ kind: 'missing'; message: string }>
	| Readonly<{
			kind: 'ambiguous';
			settingsIds: readonly number[];
			message: string;
	  }>
	| Readonly<{
			kind: 'invalid';
			fields: readonly string[];
			/** Raw candidate for the builder to name field-by-field, when one exists. */
			candidate: PayrollSettingsEvidence | null;
			provenance: PayrollCalculationSettingsProvenance | null;
			message: string;
	  }>
	| Readonly<{ kind: 'unavailable'; message: string }>;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

function daysInMonth(year: number, month: number): number {
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	return (
		[31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0
	);
}

function isValidDay(value: unknown): value is string {
	if (typeof value !== 'string' || !DAY_PATTERN.test(value)) return false;
	const year = Number(value.slice(0, 4));
	const month = Number(value.slice(5, 7));
	const day = Number(value.slice(8, 10));
	return (
		month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)
	);
}

function parseStoredBoolean(value: unknown): boolean | null {
	if (value === true || value === 1 || value === '1') return true;
	if (value === false || value === 0 || value === '0') return false;
	return null;
}

function plainFraction(value: string): string {
	let text = value.trim();
	if (text.startsWith('+')) text = text.slice(1);
	if (text.includes('.')) {
		text = text.replace(/0+$/, '').replace(/\.$/, '');
	}
	if (text.startsWith('.')) text = `0${text}`;
	return text === '' || text === '-0' ? '0' : text;
}

function parseFraction(value: unknown): string | null {
	let text: string;
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) return null;
		text = String(value);
	} else if (typeof value === 'string') {
		text = value.trim();
	} else {
		return null;
	}
	if (!DECIMAL_PATTERN.test(text)) return null;
	try {
		const parsed = R(text);
		if (parsed.lt(0) || parsed.gt(1)) return null;
	} catch {
		return null;
	}
	return plainFraction(text);
}

function dateFieldsInvalid(row: StoredPayrollCalculationSettingsRow): string[] {
	const fields: string[] = [];
	if (!isValidDay(row.effectiveFrom)) fields.push('effectiveFrom');
	if (row.effectiveTo !== null && !isValidDay(row.effectiveTo)) {
		fields.push('effectiveTo');
	}
	if (
		isValidDay(row.effectiveFrom) &&
		isValidDay(row.effectiveTo) &&
		row.effectiveTo < row.effectiveFrom
	) {
		fields.push('effectiveTo');
	}
	return fields;
}

/**
 * Pure resolution over stored rows: the single row covering `asOf` wins;
 * zero is missing, more than one is ambiguous, and malformed evidence is
 * invalid instead of defaulted.
 */
export function selectPayrollCalculationSettings(
	rows: readonly StoredPayrollCalculationSettingsRow[],
	asOf: string
): PayrollCalculationSettingsResolution {
	if (!isValidDay(asOf)) {
		throw new Error(
			`Invalid payroll calculation settings as-of date "${asOf}" — expected YYYY-MM-DD`
		);
	}

	for (const row of rows) {
		const fields = dateFieldsInvalid(row);
		if (fields.length > 0) {
			return {
				kind: 'invalid',
				fields,
				candidate: null,
				provenance: null,
				message: `Stored payroll calculation settings #${row.id} have invalid effective dates (${fields.join(', ')}), so coverage cannot be proven.`,
			};
		}
	}

	const covering = rows.filter(
		(row) =>
			row.effectiveFrom! <= asOf &&
			(row.effectiveTo === null || asOf <= row.effectiveTo)
	);
	if (covering.length === 0) {
		return {
			kind: 'missing',
			message: `No payroll calculation settings cover ${asOf}. Record explicit settings before calculating pay.`,
		};
	}
	if (covering.length > 1) {
		const settingsIds = covering.map(({ id }) => id).sort((a, b) => a - b);
		return {
			kind: 'ambiguous',
			settingsIds,
			message: `Multiple payroll calculation settings cover ${asOf} (#${settingsIds.join(', #')}). Record one effective range per date.`,
		};
	}

	const row = covering[0]!;
	const includeHolidays = parseStoredBoolean(
		row.includeHolidaysInTotalWorkingDays
	);
	const considerMarked = parseStoredBoolean(
		row.considerMarkedAttendanceOnHolidays
	);
	const fraction = parseFraction(row.dailyWagesFractionForHalfDay);
	const fields: string[] = [];
	if (row.payrollBasedOn !== 'Leave' && row.payrollBasedOn !== 'Attendance') {
		fields.push('payrollBasedOn');
	}
	if (includeHolidays === null) {
		fields.push('includeHolidaysInTotalWorkingDays');
	}
	if (considerMarked === null) {
		fields.push('considerMarkedAttendanceOnHolidays');
	}
	if (
		row.considerUnmarkedAttendanceAs !== 'Present' &&
		row.considerUnmarkedAttendanceAs !== 'Absent'
	) {
		fields.push('considerUnmarkedAttendanceAs');
	}
	if (fraction === null) {
		fields.push('dailyWagesFractionForHalfDay');
	}
	if (
		row.rounding !== 'bankers-legacy' &&
		row.rounding !== 'bankers' &&
		row.rounding !== 'commercial'
	) {
		fields.push('rounding');
	}

	const provenance: PayrollCalculationSettingsProvenance = {
		id: row.id,
		version: row.version,
		effectiveFrom: row.effectiveFrom!,
		effectiveTo: row.effectiveTo,
	};
	if (fields.length > 0) {
		// Preserve every valid field normalized and every invalid field raw so
		// the pure builder can name exactly the malformed fields. This cast is
		// safe only because the builder revalidates before pricing anything.
		const candidate = {
			payrollBasedOn: row.payrollBasedOn,
			includeHolidaysInTotalWorkingDays:
				includeHolidays ?? row.includeHolidaysInTotalWorkingDays,
			considerMarkedAttendanceOnHolidays:
				considerMarked ?? row.considerMarkedAttendanceOnHolidays,
			considerUnmarkedAttendanceAs: row.considerUnmarkedAttendanceAs,
			dailyWagesFractionForHalfDay:
				fraction ?? row.dailyWagesFractionForHalfDay,
			rounding: row.rounding,
		} as unknown as PayrollSettingsEvidence;
		return {
			kind: 'invalid',
			fields,
			candidate,
			provenance,
			message: `Stored payroll calculation settings #${row.id} are invalid (${fields.join(', ')}).`,
		};
	}

	return {
		kind: 'found',
		settings: {
			payrollBasedOn: row.payrollBasedOn as 'Leave' | 'Attendance',
			includeHolidaysInTotalWorkingDays: includeHolidays!,
			considerMarkedAttendanceOnHolidays: considerMarked!,
			considerUnmarkedAttendanceAs: row.considerUnmarkedAttendanceAs as
				| 'Present'
				| 'Absent',
			dailyWagesFractionForHalfDay: fraction!,
			rounding: row.rounding as PayrollSettingsEvidence['rounding'],
		},
		provenance,
	};
}

const settingsRowsSchema = z.array(
	z.object({
		id: z.number().int().positive(),
		version: z.number().int().positive(),
		effective_from: z.union([z.string(), z.date()]).nullable(),
		effective_to: z.union([z.string(), z.date()]).nullable(),
		payroll_based_on: z.unknown(),
		include_holidays_in_total_working_days: z.unknown(),
		consider_marked_attendance_on_holidays: z.unknown(),
		consider_unmarked_attendance_as: z.unknown(),
		daily_wages_fraction_for_half_day: z.unknown(),
		rounding: z.unknown(),
	})
);

function storedDayText(value: string | Date | null): string | null {
	if (value === null) return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? null
			: value.toISOString().slice(0, 10);
	}
	const text = value.trim();
	return text === '' ? null : text.slice(0, 10);
}

/**
 * Reads every stored settings row on the caller's connection and resolves the
 * one covering `asOf` (the payroll period start). A failed read is
 * `unavailable`, never a default.
 */
export async function readPayrollCalculationSettings(
	connection: PoolConnection,
	{ asOf }: { asOf: string }
): Promise<PayrollCalculationSettingsResolution> {
	try {
		const [rows] = await drizzle({ client: connection }).execute(sql`
			SELECT id, version, effective_from, effective_to, payroll_based_on,
			       include_holidays_in_total_working_days,
			       consider_marked_attendance_on_holidays,
			       consider_unmarked_attendance_as,
			       daily_wages_fraction_for_half_day, rounding
			FROM payroll_calculation_settings
			ORDER BY effective_from ASC, version ASC, id ASC
		`);
		const stored: StoredPayrollCalculationSettingsRow[] = settingsRowsSchema
			.parse(rows)
			.map((row) => ({
				id: row.id,
				version: row.version,
				effectiveFrom: storedDayText(row.effective_from),
				effectiveTo: storedDayText(row.effective_to),
				payrollBasedOn: row.payroll_based_on,
				includeHolidaysInTotalWorkingDays:
					row.include_holidays_in_total_working_days,
				considerMarkedAttendanceOnHolidays:
					row.consider_marked_attendance_on_holidays,
				considerUnmarkedAttendanceAs: row.consider_unmarked_attendance_as,
				dailyWagesFractionForHalfDay: row.daily_wages_fraction_for_half_day,
				rounding: row.rounding,
			}));
		return selectPayrollCalculationSettings(stored, asOf);
	} catch (error) {
		console.error(
			'Payroll calculation settings read failed',
			{ asOf },
			error instanceof Error ? error.name : 'Unknown error'
		);
		return {
			kind: 'unavailable',
			message: 'Payroll calculation settings could not be read.',
		};
	}
}
