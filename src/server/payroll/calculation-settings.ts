import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { z } from 'zod';
import {
	PAYROLL_AUDIT_ACTION,
	PAYROLL_AUDIT_ENTITY,
	auditSnapshot,
	recordPayrollAudit,
} from '@/app/api/payroll/_lib/payroll-audit';
import { R } from '@/lib/money';
import { previousSalaryDay } from '@/lib/salary-profile-timeline';
import { SALARY_WRITE_ISOLATION_SQL } from '@/lib/salary-write-isolation';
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

const validDaySchema = z
	.string()
	.refine(isValidDay, 'Enter a valid date as YYYY-MM-DD');

/**
 * One explicit, reviewed settings decision (#501). Every field is required —
 * a missing effective end, fraction, flag, or reason is rejected, never
 * defaulted — and no client-supplied id, version, or performer is accepted:
 * the server assigns the version and takes the actor from the session.
 * Values mean exactly what the reader accepts (see
 * `selectPayrollCalculationSettings`): the same enums, real booleans, and a
 * half-day fraction between 0 and 1, normalized the same way.
 */
export const payrollCalculationSettingsCommandSchema = z
	.strictObject({
		effectiveFrom: validDaySchema,
		effectiveTo: validDaySchema.nullable(),
		payrollBasedOn: z.enum(['Leave', 'Attendance']),
		includeHolidaysInTotalWorkingDays: z.boolean(),
		considerMarkedAttendanceOnHolidays: z.boolean(),
		considerUnmarkedAttendanceAs: z.enum(['Present', 'Absent']),
		dailyWagesFractionForHalfDay: z
			.union([z.string(), z.number()])
			.transform((value, context) => {
				const fraction = parseFraction(value);
				if (fraction === null) {
					context.addIssue({
						code: 'custom',
						message: 'Enter a half-day fraction between 0 and 1',
					});
					return z.NEVER;
				}
				return fraction;
			}),
		rounding: z.enum(['bankers-legacy', 'bankers', 'commercial']),
		reason: z
			.string()
			.transform((value) => value.trim())
			.pipe(
				z
					.string()
					.min(1, 'Enter a reason for recording these settings')
					.max(500, 'Keep the reason to 500 characters or fewer')
			),
	})
	.superRefine((command, context) => {
		if (
			command.effectiveTo !== null &&
			command.effectiveTo < command.effectiveFrom
		) {
			context.addIssue({
				code: 'custom',
				path: ['effectiveTo'],
				message: 'End date must be on or after the start date.',
			});
		}
	});

export type PayrollCalculationSettingsCommand = z.infer<
	typeof payrollCalculationSettingsCommandSchema
>;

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

function dbFor(connection: PoolConnection) {
	return drizzle({ client: connection });
}
type SettingsDb = ReturnType<typeof dbFor>;

async function readStoredSettingsRows(
	db: SettingsDb,
	{ forUpdate = false }: { forUpdate?: boolean } = {}
): Promise<StoredPayrollCalculationSettingsRow[]> {
	const [rows] = await db.execute(sql`
		SELECT id, version, effective_from, effective_to, payroll_based_on,
		       include_holidays_in_total_working_days,
		       consider_marked_attendance_on_holidays,
		       consider_unmarked_attendance_as,
		       daily_wages_fraction_for_half_day, rounding
		FROM payroll_calculation_settings
		ORDER BY effective_from ASC, version ASC, id ASC
		${forUpdate ? sql`FOR UPDATE` : sql``}
	`);
	return settingsRowsSchema.parse(rows).map((row) => ({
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
		const stored = await readStoredSettingsRows(dbFor(connection));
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

/** A recorded settings decision the caller may act on, or a named refusal. */
export class PayrollCalculationSettingsError extends Error {
	readonly status: 400 | 401 | 409 | 500;
	readonly code: string;

	constructor(status: 400 | 401 | 409 | 500, code: string, message: string) {
		super(message);
		this.name = 'PayrollCalculationSettingsError';
		this.status = status;
		this.code = code;
	}
}

export type RecordedPayrollCalculationSettings = Readonly<{
	id: number;
	version: number;
	effectiveFrom: string;
	effectiveTo: string | null;
	payrollBasedOn: PayrollSettingsEvidence['payrollBasedOn'];
	includeHolidaysInTotalWorkingDays: boolean;
	considerMarkedAttendanceOnHolidays: boolean;
	considerUnmarkedAttendanceAs: PayrollSettingsEvidence['considerUnmarkedAttendanceAs'];
	dailyWagesFractionForHalfDay: string;
	rounding: PayrollSettingsEvidence['rounding'];
	/** The recorded reason, or null when the row predates the write path. */
	reason: string | null;
	/** The session user who recorded it, or null for a pre-feature row. */
	recordedBy: number | null;
}>;

const actorIdSchema = z.number().int().positive();
const SETTINGS_WRITE_LOCK = 'accent:payroll_calculation_settings:write';
const lockResultSchema = z.array(
	z.object({
		acquired: z
			.union([z.number(), z.string()])
			.nullable()
			.transform((value) => (value === null ? null : Number(value))),
	})
);

async function acquireSettingsWriteLock(db: SettingsDb): Promise<void> {
	const [rows] = await db.execute(
		sql`SELECT GET_LOCK(${SETTINGS_WRITE_LOCK}, 10) AS acquired`
	);
	const acquired = lockResultSchema.parse(rows)[0]?.acquired;
	if (acquired !== 1) {
		throw new PayrollCalculationSettingsError(
			409,
			'payroll_calculation_settings_busy',
			'Payroll calculation settings are being recorded. Try again.'
		);
	}
}

async function releaseSettingsWriteLock(db: SettingsDb): Promise<void> {
	try {
		await db.execute(
			sql`SELECT RELEASE_LOCK(${SETTINGS_WRITE_LOCK}) AS released`
		);
	} catch (error) {
		// A failed release must not mask the committed outcome; MariaDB drops
		// session locks when the pooled connection dies.
		console.error(
			'Payroll calculation settings lock release failed',
			error instanceof Error ? error.name : 'Unknown error'
		);
	}
}

function windowsOverlap(
	aFrom: string,
	aTo: string | null,
	bFrom: string,
	bTo: string | null
): boolean {
	return (bTo === null || aFrom <= bTo) && (aTo === null || bFrom <= aTo);
}

const lockedRunSchema = z.array(
	z.object({
		id: z.number().int().positive(),
		month: z.number().int().min(1).max(12),
		year: z.number().int(),
		status: z.enum(['finalized', 'paid']),
	})
);

const recordedSlipSchema = z.array(
	z.object({
		id: z.number().int().positive(),
		month: z.union([z.string(), z.date()]),
	})
);

/**
 * Record one explicit settings decision for an effective window. The caller
 * passes a pooled, non-transactional connection (the route's `withDb`); this
 * command owns the transaction. A MariaDB named lock serializes writers —
 * including the first insert into the empty table, where no row lock exists —
 * and is held across the commit, released only afterwards. The transaction
 * runs at READ COMMITTED, like every salary write. Any other overlap with a
 * stored window, any locked Payroll Run or recorded Payroll Slip in the
 * protected range, or a missing/invalid audit performer refuses the write
 * and rolls back. Settings values are never edited: the one exception is
 * closing a sole open-ended predecessor at the day before the new window
 * (version advanced, old and new values in the required audit row), exactly
 * as Payroll Agreements succeed a predecessor. Nothing here creates or
 * touches a Payroll Run.
 */
export async function recordPayrollCalculationSettings(
	connection: PoolConnection,
	commandInput: unknown,
	actorId: number
): Promise<RecordedPayrollCalculationSettings> {
	if (!actorIdSchema.safeParse(actorId).success) {
		throw new PayrollCalculationSettingsError(
			401,
			'unauthorized',
			'Unauthorized'
		);
	}
	const parsed =
		payrollCalculationSettingsCommandSchema.safeParse(commandInput);
	if (!parsed.success) {
		throw new PayrollCalculationSettingsError(
			400,
			'payroll_calculation_settings_invalid_input',
			parsed.error.issues[0]?.message ??
				'Enter valid payroll calculation settings.'
		);
	}
	const command = parsed.data;
	const db = dbFor(connection);

	await acquireSettingsWriteLock(db);
	try {
		await connection.query(SALARY_WRITE_ISOLATION_SQL);
		await connection.beginTransaction();
		try {
			const existing = await readStoredSettingsRows(db, { forUpdate: true });
			for (const row of existing) {
				const fields = dateFieldsInvalid(row);
				if (fields.length > 0) {
					throw new PayrollCalculationSettingsError(
						409,
						'payroll_calculation_settings_invalid',
						`Stored payroll calculation settings #${row.id} have invalid effective dates (${fields.join(', ')}). Fix the stored dates before recording new settings.`
					);
				}
			}
			const overlapping = existing.filter((row) =>
				windowsOverlap(
					row.effectiveFrom!,
					row.effectiveTo,
					command.effectiveFrom,
					command.effectiveTo
				)
			);
			// Mirroring the Payroll Agreements predecessor rule: a sole
			// open-ended row that starts before the new window is closed at
			// the day before it (its values are never edited), so a later
			// decision can succeed it. Any other overlap refuses.
			const sole = overlapping.length === 1 ? overlapping[0] : undefined;
			const predecessor =
				sole &&
				sole.effectiveTo === null &&
				sole.effectiveFrom! < command.effectiveFrom
					? sole
					: undefined;
			if (overlapping.length > 0 && !predecessor) {
				const settingsIds = overlapping
					.map(({ id }) => id)
					.sort((a, b) => a - b);
				throw new PayrollCalculationSettingsError(
					409,
					'payroll_calculation_settings_overlap',
					`These dates overlap recorded payroll calculation settings (#${settingsIds.join(', #')}). Choose an unused period.`
				);
			}

			// Closing an open-ended predecessor withdraws its coverage from
			// the new start onward, however far that reaches.
			const protectionTo = predecessor ? null : command.effectiveTo;
			const [lockedRows] = await db.execute(sql`
				SELECT id, month, year, status
				FROM payroll_runs
				WHERE run_number = 1 AND status IN ('finalized', 'paid')
				  AND DATE(CONCAT(year, '-', LPAD(month, 2, '0'), '-01')) >= ${command.effectiveFrom}
				  ${protectionTo === null ? sql`` : sql`AND DATE(CONCAT(year, '-', LPAD(month, 2, '0'), '-01')) <= ${protectionTo}`}
				ORDER BY year ASC, month ASC
				LIMIT 1
				FOR UPDATE
			`);
			const locked = lockedRunSchema.parse(lockedRows)[0];
			if (locked) {
				const period = `${locked.year}-${String(locked.month).padStart(2, '0')}-01`;
				throw new PayrollCalculationSettingsError(
					409,
					'payroll_calculation_settings_locked_period',
					`A locked Payroll Run covers ${period}. A finalized or paid month cannot get new calculation settings. Choose a period after recorded payroll.`
				);
			}

			const [slipRows] = await db.execute(sql`
				SELECT id, month
				FROM payroll_slips
				WHERE month >= ${command.effectiveFrom}
				  ${protectionTo === null ? sql`` : sql`AND month <= ${protectionTo}`}
				ORDER BY month ASC, id ASC
				LIMIT 1
			`);
			const slip = recordedSlipSchema.parse(slipRows)[0];
			if (slip) {
				throw new PayrollCalculationSettingsError(
					409,
					'payroll_calculation_settings_recorded_period',
					`Recorded Payroll Slips cover ${storedDayText(slip.month) ?? 'an earlier period'}. Choose a period after recorded payroll.`
				);
			}

			if (predecessor) {
				const predecessorTo = previousSalaryDay(command.effectiveFrom);
				const [updateResult] = await db.execute(sql`
					UPDATE payroll_calculation_settings
					SET effective_to = ${predecessorTo},
					    version = ${predecessor.version + 1}
					WHERE id = ${predecessor.id}
				`);
				const affected = z
					.object({ affectedRows: z.number().int() })
					.parse(updateResult).affectedRows;
				if (affected !== 1) {
					throw new Error(
						'Payroll calculation settings predecessor update did not apply'
					);
				}
				await recordPayrollAudit(connection, {
					entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_CALCULATION_SETTINGS,
					entityId: predecessor.id,
					action: PAYROLL_AUDIT_ACTION.UPDATE,
					performedBy: actorId,
					oldValues: auditSnapshot({
						id: predecessor.id,
						version: predecessor.version,
						effectiveFrom: predecessor.effectiveFrom,
						effectiveTo: predecessor.effectiveTo,
						payrollBasedOn: predecessor.payrollBasedOn,
						includeHolidaysInTotalWorkingDays:
							predecessor.includeHolidaysInTotalWorkingDays,
						considerMarkedAttendanceOnHolidays:
							predecessor.considerMarkedAttendanceOnHolidays,
						considerUnmarkedAttendanceAs:
							predecessor.considerUnmarkedAttendanceAs,
						dailyWagesFractionForHalfDay:
							predecessor.dailyWagesFractionForHalfDay,
						rounding: predecessor.rounding,
					}),
					newValues: auditSnapshot({
						id: predecessor.id,
						version: predecessor.version + 1,
						effectiveFrom: predecessor.effectiveFrom,
						effectiveTo: predecessorTo,
						reason: command.reason,
					}),
					required: true,
				});
			}

			const [insertResult] = await db.execute(sql`
				INSERT INTO payroll_calculation_settings
					(version, effective_from, effective_to, payroll_based_on,
					 include_holidays_in_total_working_days,
					 consider_marked_attendance_on_holidays,
					 consider_unmarked_attendance_as,
					 daily_wages_fraction_for_half_day, rounding)
				VALUES (
					${1}, ${command.effectiveFrom}, ${command.effectiveTo},
					${command.payrollBasedOn},
					${command.includeHolidaysInTotalWorkingDays ? 1 : 0},
					${command.considerMarkedAttendanceOnHolidays ? 1 : 0},
					${command.considerUnmarkedAttendanceAs},
					${command.dailyWagesFractionForHalfDay},
					${command.rounding}
				)
			`);
			const id = z
				.object({ insertId: z.number().int().positive() })
				.parse(insertResult).insertId;

			const recorded: RecordedPayrollCalculationSettings = {
				id,
				version: 1,
				effectiveFrom: command.effectiveFrom,
				effectiveTo: command.effectiveTo,
				payrollBasedOn: command.payrollBasedOn,
				includeHolidaysInTotalWorkingDays:
					command.includeHolidaysInTotalWorkingDays,
				considerMarkedAttendanceOnHolidays:
					command.considerMarkedAttendanceOnHolidays,
				considerUnmarkedAttendanceAs: command.considerUnmarkedAttendanceAs,
				dailyWagesFractionForHalfDay: command.dailyWagesFractionForHalfDay,
				rounding: command.rounding,
				reason: command.reason,
				recordedBy: actorId,
			};
			await recordPayrollAudit(connection, {
				entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_CALCULATION_SETTINGS,
				entityId: id,
				action: PAYROLL_AUDIT_ACTION.CREATE,
				performedBy: actorId,
				newValues: auditSnapshot({
					id,
					version: 1,
					effectiveFrom: command.effectiveFrom,
					effectiveTo: command.effectiveTo,
					payrollBasedOn: command.payrollBasedOn,
					includeHolidaysInTotalWorkingDays:
						command.includeHolidaysInTotalWorkingDays,
					considerMarkedAttendanceOnHolidays:
						command.considerMarkedAttendanceOnHolidays,
					considerUnmarkedAttendanceAs: command.considerUnmarkedAttendanceAs,
					dailyWagesFractionForHalfDay: command.dailyWagesFractionForHalfDay,
					rounding: command.rounding,
					reason: command.reason,
				}),
				required: true,
			});
			await connection.commit();
			return recorded;
		} catch (error) {
			await connection.rollback().catch(() => undefined);
			if (
				error instanceof Error &&
				(error as { code?: unknown }).code === 'ER_DUP_ENTRY'
			) {
				throw new PayrollCalculationSettingsError(
					409,
					'payroll_calculation_settings_overlap',
					'These dates overlap recorded payroll calculation settings. Choose an unused period.'
				);
			}
			throw error;
		}
	} finally {
		await releaseSettingsWriteLock(db);
	}
}

function decodeRecordedSettings(
	row: StoredPayrollCalculationSettingsRow
): RecordedPayrollCalculationSettings {
	const invalid = (message: string) =>
		new PayrollCalculationSettingsError(
			500,
			'payroll_calculation_settings_invalid',
			message
		);
	if (!isValidDay(row.effectiveFrom)) {
		throw invalid(
			`Stored payroll calculation settings #${row.id} have invalid effective dates.`
		);
	}
	const resolution = selectPayrollCalculationSettings([row], row.effectiveFrom);
	if (resolution.kind !== 'found') {
		throw invalid(
			resolution.kind === 'invalid'
				? `Stored payroll calculation settings #${row.id} are invalid (${resolution.fields.join(', ')}).`
				: `Stored payroll calculation settings #${row.id} could not be read.`
		);
	}
	return {
		id: row.id,
		version: row.version,
		effectiveFrom: row.effectiveFrom,
		effectiveTo: row.effectiveTo,
		...resolution.settings,
		reason: null,
		recordedBy: null,
	};
}

function auditReason(value: unknown): string | null {
	let parsed: unknown = value;
	if (typeof value === 'string') {
		try {
			parsed = JSON.parse(value);
		} catch {
			return null;
		}
	}
	if (
		parsed !== null &&
		typeof parsed === 'object' &&
		'reason' in parsed &&
		typeof parsed.reason === 'string'
	) {
		return parsed.reason;
	}
	return null;
}

const settingsAuditRowsSchema = z.array(
	z.object({
		entity_id: z.number().int().positive(),
		performed_by: z.number().int().positive(),
		new_values: z.unknown(),
	})
);

/**
 * Every recorded settings row, decoded with the reader's semantics and
 * merged with the reason and actor from its required `create` audit row.
 * Rows written before this write path carry `reason: null` /
 * `recordedBy: null`; a malformed stored row fails the whole list closed
 * instead of being listed as a guess.
 */
export async function listPayrollCalculationSettings(
	connection: PoolConnection
): Promise<RecordedPayrollCalculationSettings[]> {
	const db = dbFor(connection);
	const decoded = (await readStoredSettingsRows(db)).map(
		decodeRecordedSettings
	);
	if (decoded.length === 0) return decoded;

	const [auditRows] = await db.execute(sql`
		SELECT entity_id, performed_by, new_values
		FROM payroll_audit_logs
		WHERE entity_type = ${PAYROLL_AUDIT_ENTITY.PAYROLL_CALCULATION_SETTINGS}
		  AND action = ${PAYROLL_AUDIT_ACTION.CREATE}
		  AND entity_id IN (${sql.join(
				decoded.map(({ id }) => sql`${id}`),
				sql`, `
			)})
		ORDER BY id ASC
	`);
	const reasonById = new Map<
		number,
		{ reason: string | null; recordedBy: number }
	>();
	for (const row of settingsAuditRowsSchema.parse(auditRows)) {
		reasonById.set(row.entity_id, {
			reason: auditReason(row.new_values),
			recordedBy: row.performed_by,
		});
	}
	return decoded.map((row) => {
		const audit = reasonById.get(row.id);
		return audit
			? { ...row, reason: audit.reason, recordedBy: audit.recordedBy }
			: row;
	});
}
