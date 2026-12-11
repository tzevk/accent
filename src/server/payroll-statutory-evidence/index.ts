import { asc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { z } from 'zod';
import {
	statutoryCompanySettingsSchema,
	statutoryDateSchema,
	statutoryEmployeeEligibilitySchema,
	statutoryIdSchema,
	statutoryOpeningsSchema,
	type StatutoryCompanySettingsRecord,
	type StatutoryEmployeeEligibilityRecord,
	type StatutoryOpeningRecord,
	type StatutoryOpenings,
} from '@/lib/statutory-payroll-evidence';
import { previousSalaryDay } from '@/lib/salary-profile-timeline';
import {
	statutoryCompanySettings,
	statutoryEmployeeEligibility,
	statutoryOpenings,
} from './db-schema';

/**
 * Durable reviewed statutory payroll evidence (#501, ADR-0040): dated
 * company settings, dated employee eligibility, and reviewed opening
 * figures in three additive tables. Nothing here reads or writes the raw
 * `employee_salary_profile` table, and recorded Payroll Slips are only read
 * (as a write-time overlap guard for tax openings).
 *
 * Writers follow the Payroll Agreements pattern: the caller owns a READ
 * COMMITTED transaction, employee-scoped commands lock the Employee row
 * first, reviewed dates cannot move, a new dated revision closes an open
 * predecessor the day before it starts, and every edit appends the prior
 * state to `review_history` with a version bump.
 */

const companyKeySchema = z
	.string()
	.trim()
	.min(1, 'Enter the company identity exactly as the caller resolved it')
	.max(100);

const targetSchema = z.strictObject({
	id: statutoryIdSchema,
	version: statutoryIdSchema,
});

const fiscalYearStartSchema = statutoryDateSchema.refine(
	(value) => value.endsWith('-04-01'),
	'Enter the fiscal year start as 1 April (YYYY-04-01)'
);

/** Query-side reuse of the writer's company-key and fiscal-year contracts. */
export const statutoryCompanyKeySchema = companyKeySchema;
export const statutoryFiscalYearStartSchema = fiscalYearStartSchema;

export const statutoryPayrollEvidenceCommandSchema = z.discriminatedUnion(
	'operation',
	[
		z.strictObject({
			operation: z.literal('reviewCompanySettings'),
			companyKey: companyKeySchema,
			target: targetSchema.nullable(),
			effectiveFrom: statutoryDateSchema,
			effectiveTo: statutoryDateSchema.nullable(),
			settings: statutoryCompanySettingsSchema,
		}),
		z.strictObject({
			operation: z.literal('reviewEmployeeEligibility'),
			employeeId: statutoryIdSchema,
			target: targetSchema.nullable(),
			effectiveFrom: statutoryDateSchema,
			effectiveTo: statutoryDateSchema.nullable(),
			eligibility: statutoryEmployeeEligibilitySchema,
		}),
		z.strictObject({
			operation: z.literal('reviewOpeningFigures'),
			employeeId: statutoryIdSchema,
			fiscalYearStart: fiscalYearStartSchema,
			target: targetSchema.nullable(),
			openings: statutoryOpeningsSchema,
		}),
	]
);

export type StatutoryPayrollEvidenceCommand = z.infer<
	typeof statutoryPayrollEvidenceCommandSchema
>;

export class StatutoryPayrollEvidenceError extends Error {
	readonly status: 404 | 409 | 422;

	constructor(status: 404 | 409 | 422, message: string) {
		super(message);
		this.status = status;
	}
}

function dbFor(connection: PoolConnection) {
	return drizzle({ client: connection });
}
type EvidenceDb = ReturnType<typeof dbFor>;

/**
 * The migration stores these values in MariaDB JSON columns, which mysql2
 * returns already parsed even though the partial Drizzle mapping declares
 * `longtext`. Accept either the parsed value or its stored text form.
 */
function parsedJson(value: unknown): unknown {
	return typeof value === 'string' ? JSON.parse(value) : value;
}

function jsonText(value: unknown): string {
	return typeof value === 'string' ? value : JSON.stringify(value);
}

function withHistory(
	storedHistory: string,
	entry: Readonly<Record<string, unknown>>
): string {
	const history = z.array(z.unknown()).parse(parsedJson(storedHistory));
	return JSON.stringify([...history, entry]);
}

// ── Reads ───────────────────────────────────────────────────────────────

type StoredCompanySettings = typeof statutoryCompanySettings.$inferSelect;
type StoredEmployeeEligibility =
	typeof statutoryEmployeeEligibility.$inferSelect;
type StoredOpenings = typeof statutoryOpenings.$inferSelect;

function decodeCompanySettings({
	settings,
	reviewHistory: _history,
	...row
}: StoredCompanySettings): StatutoryCompanySettingsRecord {
	return {
		...row,
		settings:
			settings === null
				? null
				: statutoryCompanySettingsSchema.parse(parsedJson(settings)),
	};
}

function decodeEmployeeEligibility({
	eligibility,
	reviewHistory: _history,
	...row
}: StoredEmployeeEligibility): StatutoryEmployeeEligibilityRecord {
	return {
		...row,
		eligibility:
			eligibility === null
				? null
				: statutoryEmployeeEligibilitySchema.parse(parsedJson(eligibility)),
	};
}

function decodeOpenings({
	openings,
	reviewHistory: _history,
	...row
}: StoredOpenings): StatutoryOpeningRecord {
	if (openings === null || row.reviewedBy === null || row.reviewedAt === null) {
		throw new Error(
			`Statutory opening record #${row.id} is stored without reviewed terms`
		);
	}
	return {
		...row,
		openings: statutoryOpeningsSchema.parse(parsedJson(openings)),
		reviewedBy: row.reviewedBy,
		reviewedAt: row.reviewedAt,
	};
}

export async function readStatutoryCompanySettingsRecords(
	connection: PoolConnection,
	companyKey: string
): Promise<readonly StatutoryCompanySettingsRecord[]> {
	const parsedKey = companyKeySchema.parse(companyKey);
	const rows = await dbFor(connection)
		.select()
		.from(statutoryCompanySettings)
		.where(eq(statutoryCompanySettings.companyKey, parsedKey))
		.orderBy(
			asc(statutoryCompanySettings.effectiveFrom),
			asc(statutoryCompanySettings.id)
		);
	return rows.map(decodeCompanySettings);
}

export async function readStatutoryEmployeeEligibilityRecords(
	connection: PoolConnection,
	employeeId: number
): Promise<readonly StatutoryEmployeeEligibilityRecord[]> {
	const parsedId = statutoryIdSchema.parse(employeeId);
	const rows = await dbFor(connection)
		.select()
		.from(statutoryEmployeeEligibility)
		.where(eq(statutoryEmployeeEligibility.employeeId, parsedId))
		.orderBy(
			asc(statutoryEmployeeEligibility.effectiveFrom),
			asc(statutoryEmployeeEligibility.id)
		);
	return rows.map(decodeEmployeeEligibility);
}

export async function readStatutoryOpeningRecords(
	connection: PoolConnection,
	{
		employeeId,
		fiscalYearStart,
	}: { employeeId: number; fiscalYearStart: string }
): Promise<readonly StatutoryOpeningRecord[]> {
	const parsedId = statutoryIdSchema.parse(employeeId);
	const parsedFiscalYearStart = fiscalYearStartSchema.parse(fiscalYearStart);
	const rows = await dbFor(connection)
		.select()
		.from(statutoryOpenings)
		.where(eq(statutoryOpenings.employeeId, parsedId))
		.orderBy(asc(statutoryOpenings.id));
	return rows
		.map(decodeOpenings)
		.filter((record) => record.fiscalYearStart === parsedFiscalYearStart);
}

// ── Write helpers ───────────────────────────────────────────────────────

async function lockEmployee(db: EvidenceDb, employeeId: number): Promise<void> {
	const [rows] = await db.execute(sql`
		SELECT id FROM employees
		WHERE id = ${employeeId} AND isDelete = 0
		FOR UPDATE
	`);
	const employees = z.array(z.object({ id: statutoryIdSchema })).parse(rows);
	if (!employees[0]) {
		throw new StatutoryPayrollEvidenceError(404, 'Employee not found.');
	}
}

type DateRange = Readonly<{ from: string | null; to: string | null }>;

function rangesOverlap(a: DateRange, b: DateRange): boolean {
	const aEndsBeforeB = a.to !== null && b.from !== null && a.to < b.from;
	const bEndsBeforeA = b.to !== null && a.from !== null && b.to < a.from;
	return !aEndsBeforeB && !bEndsBeforeA;
}

function assertRangeSane(
	effectiveFrom: string,
	effectiveTo: string | null
): void {
	if (effectiveTo !== null && effectiveTo < effectiveFrom) {
		throw new StatutoryPayrollEvidenceError(
			422,
			'End date must be on or after the start date.'
		);
	}
}

// ── Company settings writer ─────────────────────────────────────────────

async function storedCompanyRows(db: EvidenceDb, companyKey: string) {
	const [rows] = await db.execute(sql`
		SELECT * FROM payroll_statutory_company_settings
		WHERE company_key = ${companyKey}
		FOR UPDATE
	`);
	return z
		.array(
			z.object({
				id: statutoryIdSchema,
				company_key: companyKeySchema,
				effective_from: statutoryDateSchema.nullable(),
				effective_to: statutoryDateSchema.nullable(),
				settings: z.unknown().nullable(),
				reviewed_by: z.number().int().positive().nullable(),
				reviewed_at: z.string().nullable(),
				version: statutoryIdSchema,
				review_history: z.unknown(),
			})
		)
		.parse(rows);
}

async function runCompanySettingsCommand(
	db: EvidenceDb,
	command: Extract<
		StatutoryPayrollEvidenceCommand,
		{ operation: 'reviewCompanySettings' }
	>,
	actorId: number
) {
	assertRangeSane(command.effectiveFrom, command.effectiveTo);
	const rows = await storedCompanyRows(db, command.companyKey);
	const current =
		command.target === null
			? undefined
			: rows.find(({ id }) => id === command.target!.id);
	if (
		command.target !== null &&
		(!current || current.version !== command.target.version)
	) {
		throw new StatutoryPayrollEvidenceError(
			409,
			'These company statutory settings are no longer editable at this version. Reload and review the latest terms.'
		);
	}
	if (
		current?.settings !== null &&
		current !== undefined &&
		(current.effective_from !== command.effectiveFrom ||
			current.effective_to !== command.effectiveTo)
	) {
		throw new StatutoryPayrollEvidenceError(
			409,
			'Reviewed dates cannot be changed. Record a dated revision instead.'
		);
	}
	const overlaps = rows.filter(
		(row) =>
			row.id !== current?.id &&
			rangesOverlap(
				{ from: row.effective_from, to: row.effective_to },
				{ from: command.effectiveFrom, to: command.effectiveTo }
			)
	);
	const predecessor =
		!current &&
		overlaps.length === 1 &&
		overlaps[0]!.settings !== null &&
		overlaps[0]!.effective_to === null &&
		overlaps[0]!.effective_from !== null &&
		overlaps[0]!.effective_from < command.effectiveFrom
			? overlaps[0]
			: undefined;
	if (overlaps.length > 0 && !predecessor) {
		throw new StatutoryPayrollEvidenceError(
			409,
			'These dates overlap other company statutory settings. Review the effective dates first.'
		);
	}
	if (predecessor) {
		await db.execute(sql`
			UPDATE payroll_statutory_company_settings
			SET effective_to = ${previousSalaryDay(command.effectiveFrom)},
				version = version + 1,
				review_history = ${withHistory(jsonText(predecessor.review_history), {
					version: predecessor.version,
					effectiveFrom: predecessor.effective_from,
					effectiveTo: predecessor.effective_to,
					settings:
						predecessor.settings === null
							? null
							: parsedJson(predecessor.settings),
					reviewedAt: predecessor.reviewed_at,
					reviewedBy: predecessor.reviewed_by,
				})}
			WHERE id = ${predecessor.id}
		`);
	}
	const settingsText = JSON.stringify(command.settings);
	if (current) {
		await db.execute(sql`
			UPDATE payroll_statutory_company_settings
			SET effective_from = ${command.effectiveFrom},
				effective_to = ${command.effectiveTo},
				settings = ${settingsText},
				reviewed_by = ${actorId},
				reviewed_at = UTC_TIMESTAMP(3),
				version = ${current.version + 1},
				review_history = ${
					current.settings === null
						? jsonText(current.review_history)
						: withHistory(jsonText(current.review_history), {
								version: current.version,
								effectiveFrom: current.effective_from,
								effectiveTo: current.effective_to,
								settings: parsedJson(current.settings),
								reviewedAt: current.reviewed_at,
								reviewedBy: current.reviewed_by,
							})
				}
			WHERE id = ${current.id}
		`);
		return {
			operation: command.operation,
			id: current.id,
			version: current.version + 1,
		};
	}
	const [inserted] = await db.execute(sql`
		INSERT INTO payroll_statutory_company_settings
			(company_key, effective_from, effective_to, settings, reviewed_by, reviewed_at)
		VALUES
			(${command.companyKey}, ${command.effectiveFrom}, ${command.effectiveTo}, ${settingsText}, ${actorId}, UTC_TIMESTAMP(3))
	`);
	const insertId =
		inserted && typeof inserted === 'object' && 'insertId' in inserted
			? Number((inserted as { insertId: unknown }).insertId)
			: Number.NaN;
	return { operation: command.operation, id: insertId, version: 1 };
}

// ── Employee eligibility writer ─────────────────────────────────────────

async function storedEmployeeRows(db: EvidenceDb, employeeId: number) {
	const [rows] = await db.execute(sql`
		SELECT * FROM payroll_statutory_employee_eligibility
		WHERE employee_id = ${employeeId}
		FOR UPDATE
	`);
	return z
		.array(
			z.object({
				id: statutoryIdSchema,
				employee_id: statutoryIdSchema,
				effective_from: statutoryDateSchema.nullable(),
				effective_to: statutoryDateSchema.nullable(),
				eligibility: z.unknown().nullable(),
				reviewed_by: z.number().int().positive().nullable(),
				reviewed_at: z.string().nullable(),
				version: statutoryIdSchema,
				review_history: z.unknown(),
			})
		)
		.parse(rows);
}

async function runEmployeeEligibilityCommand(
	db: EvidenceDb,
	command: Extract<
		StatutoryPayrollEvidenceCommand,
		{ operation: 'reviewEmployeeEligibility' }
	>,
	actorId: number
) {
	await lockEmployee(db, command.employeeId);
	assertRangeSane(command.effectiveFrom, command.effectiveTo);
	const rows = await storedEmployeeRows(db, command.employeeId);
	const current =
		command.target === null
			? undefined
			: rows.find(({ id }) => id === command.target!.id);
	if (
		command.target !== null &&
		(!current || current.version !== command.target.version)
	) {
		throw new StatutoryPayrollEvidenceError(
			409,
			'This employee statutory eligibility is no longer editable at this version. Reload and review the latest terms.'
		);
	}
	if (
		current !== undefined &&
		current.eligibility !== null &&
		(current.effective_from !== command.effectiveFrom ||
			current.effective_to !== command.effectiveTo)
	) {
		throw new StatutoryPayrollEvidenceError(
			409,
			'Reviewed dates cannot be changed. Record a dated revision instead.'
		);
	}
	const overlaps = rows.filter(
		(row) =>
			row.id !== current?.id &&
			rangesOverlap(
				{ from: row.effective_from, to: row.effective_to },
				{ from: command.effectiveFrom, to: command.effectiveTo }
			)
	);
	const predecessor =
		!current &&
		overlaps.length === 1 &&
		overlaps[0]!.eligibility !== null &&
		overlaps[0]!.effective_to === null &&
		overlaps[0]!.effective_from !== null &&
		overlaps[0]!.effective_from < command.effectiveFrom
			? overlaps[0]
			: undefined;
	if (overlaps.length > 0 && !predecessor) {
		throw new StatutoryPayrollEvidenceError(
			409,
			'These dates overlap other employee statutory eligibility. Review the effective dates first.'
		);
	}
	if (predecessor) {
		await db.execute(sql`
			UPDATE payroll_statutory_employee_eligibility
			SET effective_to = ${previousSalaryDay(command.effectiveFrom)},
				version = version + 1,
				review_history = ${withHistory(jsonText(predecessor.review_history), {
					version: predecessor.version,
					effectiveFrom: predecessor.effective_from,
					effectiveTo: predecessor.effective_to,
					eligibility:
						predecessor.eligibility === null
							? null
							: parsedJson(predecessor.eligibility),
					reviewedAt: predecessor.reviewed_at,
					reviewedBy: predecessor.reviewed_by,
				})}
			WHERE id = ${predecessor.id}
		`);
	}
	const eligibilityText = JSON.stringify(command.eligibility);
	if (current) {
		await db.execute(sql`
			UPDATE payroll_statutory_employee_eligibility
			SET effective_from = ${command.effectiveFrom},
				effective_to = ${command.effectiveTo},
				eligibility = ${eligibilityText},
				reviewed_by = ${actorId},
				reviewed_at = UTC_TIMESTAMP(3),
				version = ${current.version + 1},
				review_history = ${
					current.eligibility === null
						? jsonText(current.review_history)
						: withHistory(jsonText(current.review_history), {
								version: current.version,
								effectiveFrom: current.effective_from,
								effectiveTo: current.effective_to,
								eligibility: parsedJson(current.eligibility),
								reviewedAt: current.reviewed_at,
								reviewedBy: current.reviewed_by,
							})
				}
			WHERE id = ${current.id}
		`);
		return {
			operation: command.operation,
			id: current.id,
			version: current.version + 1,
		};
	}
	const [inserted] = await db.execute(sql`
		INSERT INTO payroll_statutory_employee_eligibility
			(employee_id, effective_from, effective_to, eligibility, reviewed_by, reviewed_at)
		VALUES
			(${command.employeeId}, ${command.effectiveFrom}, ${command.effectiveTo}, ${eligibilityText}, ${actorId}, UTC_TIMESTAMP(3))
	`);
	const insertId =
		inserted && typeof inserted === 'object' && 'insertId' in inserted
			? Number((inserted as { insertId: unknown }).insertId)
			: Number.NaN;
	return { operation: command.operation, id: insertId, version: 1 };
}

// ── Opening figures writer ──────────────────────────────────────────────

type CoverageFigure = Readonly<{
	figure:
		| 'taxableEarningsOpening'
		| 'taxDeductedOpening'
		| 'professionalTaxOpening';
	from: string;
	through: string;
}>;

function coverageFigures(
	openings: StatutoryOpenings
): readonly CoverageFigure[] {
	const figures: CoverageFigure[] = [];
	if (openings.taxableEarningsOpening) {
		figures.push({
			figure: 'taxableEarningsOpening',
			from: openings.taxableEarningsOpening.coversFromMonth,
			through: openings.taxableEarningsOpening.coversThroughMonth,
		});
	}
	if (openings.taxDeductedOpening) {
		figures.push({
			figure: 'taxDeductedOpening',
			from: openings.taxDeductedOpening.coversFromMonth,
			through: openings.taxDeductedOpening.coversThroughMonth,
		});
	}
	if (openings.professionalTaxOpening) {
		figures.push({
			figure: 'professionalTaxOpening',
			from: openings.professionalTaxOpening.coversFromMonth,
			through: openings.professionalTaxOpening.coversThroughMonth,
		});
	}
	return figures;
}

function fiscalYearEnd(fiscalYearStart: string): string {
	const year = Number(fiscalYearStart.slice(0, 4));
	return `${year + 1}-03-31`;
}

function assertOpeningsWithinFiscalYear(
	fiscalYearStart: string,
	openings: StatutoryOpenings
): void {
	const end = fiscalYearEnd(fiscalYearStart);
	for (const figure of coverageFigures(openings)) {
		if (figure.from < fiscalYearStart || figure.through > end) {
			throw new StatutoryPayrollEvidenceError(
				422,
				`Opening coverage for ${figure.figure} must lie inside the fiscal year starting ${fiscalYearStart}.`
			);
		}
	}
}

async function storedOpeningRows(db: EvidenceDb, employeeId: number) {
	const [rows] = await db.execute(sql`
		SELECT * FROM payroll_statutory_openings
		WHERE employee_id = ${employeeId}
		FOR UPDATE
	`);
	return z
		.array(
			z.object({
				id: statutoryIdSchema,
				employee_id: statutoryIdSchema,
				fiscal_year_start: statutoryDateSchema,
				openings: z.unknown(),
				reviewed_by: z.number().int().positive(),
				reviewed_at: z.string(),
				version: statutoryIdSchema,
				review_history: z.unknown(),
			})
		)
		.parse(rows)
		.map((row) => ({
			...row,
			terms: statutoryOpeningsSchema.parse(parsedJson(row.openings)),
		}));
}

async function assertTaxOpeningClearOfSlips(
	db: EvidenceDb,
	employeeId: number,
	openings: StatutoryOpenings
): Promise<void> {
	const taxFigure = openings.taxDeductedOpening;
	if (!taxFigure) return;
	const [rows] = await db.execute(sql`
		SELECT id, month FROM payroll_slips
		WHERE employee_id = ${employeeId}
		  AND month >= ${taxFigure.coversFromMonth}
		  AND month <= ${taxFigure.coversThroughMonth}
		ORDER BY month ASC, id ASC
		LIMIT 1
	`);
	const slips = z
		.array(
			z.object({
				id: statutoryIdSchema,
				month: z.union([z.string(), z.date()]),
			})
		)
		.parse(rows);
	if (slips[0]) {
		throw new StatutoryPayrollEvidenceError(
			409,
			'The tax deducted opening covers a month with a recorded Payroll Slip. Record openings only for months without a recorded slip, or choose a different coverage.'
		);
	}
}

async function runOpeningFiguresCommand(
	db: EvidenceDb,
	command: Extract<
		StatutoryPayrollEvidenceCommand,
		{ operation: 'reviewOpeningFigures' }
	>,
	actorId: number
) {
	await lockEmployee(db, command.employeeId);
	assertOpeningsWithinFiscalYear(command.fiscalYearStart, command.openings);
	const rows = await storedOpeningRows(db, command.employeeId);
	const current =
		command.target === null
			? undefined
			: rows.find(({ id }) => id === command.target!.id);
	if (
		command.target !== null &&
		(!current || current.version !== command.target.version)
	) {
		throw new StatutoryPayrollEvidenceError(
			409,
			'These opening figures are no longer editable at this version. Reload and review the latest terms.'
		);
	}
	if (
		current !== undefined &&
		current.fiscal_year_start !== command.fiscalYearStart
	) {
		throw new StatutoryPayrollEvidenceError(
			409,
			'The fiscal year of reviewed opening figures cannot be changed. Record a new opening record instead.'
		);
	}
	const peers = rows.filter(
		(row) =>
			row.id !== current?.id &&
			row.fiscal_year_start === command.fiscalYearStart
	);
	for (const figure of coverageFigures(command.openings)) {
		for (const peer of peers) {
			for (const peerFigure of coverageFigures(peer.terms)) {
				if (
					peerFigure.figure === figure.figure &&
					rangesOverlap(
						{ from: peerFigure.from, to: peerFigure.through },
						{ from: figure.from, to: figure.through }
					)
				) {
					throw new StatutoryPayrollEvidenceError(
						409,
						`Opening coverage for ${figure.figure} overlaps opening record #${peer.id}. Review the coverage months first.`
					);
				}
			}
		}
	}
	if (
		command.openings.otherIncomes !== null &&
		peers.some((peer) => peer.terms.otherIncomes !== null)
	) {
		throw new StatutoryPayrollEvidenceError(
			409,
			'Other-source income is already asserted for this fiscal year. Edit that opening record instead.'
		);
	}
	await assertTaxOpeningClearOfSlips(db, command.employeeId, command.openings);
	const openingsText = JSON.stringify(command.openings);
	if (current) {
		await db.execute(sql`
			UPDATE payroll_statutory_openings
			SET openings = ${openingsText},
				reviewed_by = ${actorId},
				reviewed_at = UTC_TIMESTAMP(3),
				version = ${current.version + 1},
				review_history = ${withHistory(jsonText(current.review_history), {
					version: current.version,
					fiscalYearStart: current.fiscal_year_start,
					openings: parsedJson(current.openings),
					reviewedAt: current.reviewed_at,
					reviewedBy: current.reviewed_by,
				})}
			WHERE id = ${current.id}
		`);
		return {
			operation: command.operation,
			id: current.id,
			version: current.version + 1,
		};
	}
	const [inserted] = await db.execute(sql`
		INSERT INTO payroll_statutory_openings
			(employee_id, fiscal_year_start, openings, reviewed_by, reviewed_at)
		VALUES
			(${command.employeeId}, ${command.fiscalYearStart}, ${openingsText}, ${actorId}, UTC_TIMESTAMP(3))
	`);
	const insertId =
		inserted && typeof inserted === 'object' && 'insertId' in inserted
			? Number((inserted as { insertId: unknown }).insertId)
			: Number.NaN;
	return { operation: command.operation, id: insertId, version: 1 };
}

/**
 * The caller owns a READ COMMITTED transaction. Employee-scoped commands
 * lock the Employee row first; company-scoped commands lock the company's
 * evidence rows.
 */
export async function runStatutoryPayrollEvidenceCommand(
	connection: PoolConnection,
	command: StatutoryPayrollEvidenceCommand,
	actorId: number
) {
	statutoryIdSchema.parse(actorId);
	const db = dbFor(connection);
	switch (command.operation) {
		case 'reviewCompanySettings':
			return runCompanySettingsCommand(db, command, actorId);
		case 'reviewEmployeeEligibility':
			return runEmployeeEligibilityCommand(db, command, actorId);
		case 'reviewOpeningFigures':
			return runOpeningFiguresCommand(db, command, actorId);
	}
}
