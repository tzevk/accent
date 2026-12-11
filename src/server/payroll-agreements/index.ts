import { asc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { z } from 'zod';
import {
	agreementDateSchema,
	agreementIdSchema,
	parseStoredPayrollAgreementTerms,
	payrollAgreementSource,
	payrollAgreementTermsSchema,
	selectPayrollAgreement,
	type PayrollAgreement,
	type PayrollAgreementResolution,
} from '@/lib/payroll-agreement';
import {
	normalizeSalaryDate,
	previousSalaryDay,
} from '@/lib/salary-profile-timeline';
import {
	currentMonthStart,
	isEligibleAgreement,
	serverPayrollDate,
} from '@/lib/salary-profile-commands/internal';
import { payrollAgreements } from './db-schema';

export const payrollAgreementCommandSchema = z.discriminatedUnion('operation', [
	z.strictObject({
		operation: z.literal('copy'),
		employeeId: agreementIdSchema,
	}),
	z.strictObject({
		operation: z.literal('review'),
		employeeId: agreementIdSchema,
		target: z
			.strictObject({ id: agreementIdSchema, version: agreementIdSchema })
			.nullable(),
		effectiveFrom: agreementDateSchema,
		effectiveTo: agreementDateSchema.nullable(),
		terms: payrollAgreementTermsSchema,
	}),
]);

type AgreementCommand = z.infer<typeof payrollAgreementCommandSchema>;
function dbFor(connection: PoolConnection) {
	return drizzle({ client: connection });
}
type AgreementDb = ReturnType<typeof dbFor>;
type StoredAgreement = typeof payrollAgreements.$inferSelect;

const legacySnapshotSchema = z.record(
	z.string(),
	z.union([z.string(), z.number(), z.null()])
);
const legacyRowsSchema = z.array(
	legacySnapshotSchema.and(
		z.object({
			id: agreementIdSchema,
			effective_from: z.string(),
			effective_to: z.string().nullable(),
			is_active: z.number().nullable(),
			cancelled_at: z.string().nullable(),
		})
	)
);

export class PayrollAgreementError extends Error {
	readonly status: 404 | 409 | 422;

	constructor(status: 404 | 409 | 422, message: string) {
		super(message);
		this.status = status;
	}
}

async function employeeForAgreement(
	db: AgreementDb,
	employeeId: number,
	lock: boolean
) {
	const [rows] = await db.execute(sql`
		SELECT id, COALESCE(joining_date, hire_date) AS employment_start
		FROM employees
		WHERE id = ${employeeId} AND isDelete = 0
		${lock ? sql`FOR UPDATE` : sql``}
	`);
	const employees = z
		.array(
			z.object({
				id: agreementIdSchema,
				employment_start: z.string().nullable(),
			})
		)
		.parse(rows);
	if (!employees[0])
		throw new PayrollAgreementError(404, 'Employee not found.');
	return employees[0];
}

async function storedAgreements(db: AgreementDb, employeeId: number) {
	return db
		.select()
		.from(payrollAgreements)
		.where(eq(payrollAgreements.employeeId, employeeId))
		.orderBy(asc(payrollAgreements.effectiveFrom), asc(payrollAgreements.id));
}

/**
 * The migration stores these values in MariaDB JSON columns, which mysql2
 * returns already parsed even though the partial Drizzle mapping declares
 * `longtext`. Accept either the parsed value or its stored text form.
 */
function parsedJson(value: unknown): unknown {
	return typeof value === 'string' ? JSON.parse(value) : value;
}

/** Inverse of `parsedJson` for values reused as write parameters. */
function jsonText(value: unknown): string {
	return typeof value === 'string' ? value : JSON.stringify(value);
}

function decodeAgreement({
	legacySnapshot,
	terms,
	isEligible,
	reviewHistory: _history,
	...row
}: StoredAgreement): PayrollAgreement {
	return {
		...row,
		isEligible: isEligible === 1,
		legacySnapshot:
			legacySnapshot === null
				? null
				: legacySnapshotSchema.parse(parsedJson(legacySnapshot)),
		// Pre-feature hourly terms decode to the unresolved legacy shape
		// (missing wage component) instead of failing the whole read.
		terms:
			terms === null
				? null
				: parseStoredPayrollAgreementTerms(parsedJson(terms)),
	};
}

export async function readPayrollAgreements(
	connection: PoolConnection,
	employeeId: number
) {
	const db = dbFor(connection);
	await employeeForAgreement(db, employeeId, false);
	return (await storedAgreements(db, employeeId)).map(decodeAgreement);
}

/** Pass the payroll anchor (later of period start and employment start). */
export async function resolvePayrollAgreement(
	connection: PoolConnection,
	{ employeeId, asOf }: { employeeId: number; asOf: string }
): Promise<PayrollAgreementResolution> {
	agreementDateSchema.parse(asOf);
	agreementIdSchema.parse(employeeId);
	try {
		return selectPayrollAgreement(
			await readPayrollAgreements(connection, employeeId),
			asOf
		);
	} catch (error) {
		console.error(
			'Unable to read effective payroll agreement for Employee',
			employeeId,
			error instanceof Error ? error.name : 'Unknown error'
		);
		return {
			kind: 'unavailable',
			message: 'Payroll agreements could not be read.',
		};
	}
}

async function uncopiedProfiles(db: AgreementDb, employeeId: number) {
	const [rows] = await db.execute(sql`
		SELECT source.*
		FROM employee_salary_profile AS source
		LEFT JOIN payroll_agreements AS copied ON copied.legacy_profile_id = source.id
		WHERE source.employee_id = ${employeeId} AND copied.id IS NULL
		ORDER BY source.id
	`);
	return legacyRowsSchema.parse(rows);
}

async function assertRangeUnused(
	db: AgreementDb,
	employeeId: number,
	start: string,
	end: string | null
) {
	const month = `${start.slice(0, 7)}-01`;
	const [rows] = await db.execute(sql`
		SELECT id FROM employee_salary_payroll_use
		WHERE employee_id = ${employeeId}
		  AND (
		    month IS NULL
		    OR (
		      agreement_source = ${payrollAgreementSource}
		      AND month >= ${month}
		      ${end === null ? sql`` : sql`AND month <= ${end}`}
		    )
		  )
		LIMIT 1
	`);
	if (z.array(z.object({ id: agreementIdSchema })).parse(rows).length > 0) {
		throw new PayrollAgreementError(
			409,
			'Recorded payroll use protects these dates. Choose an unused period.'
		);
	}
}

function historyWithCurrent(row: StoredAgreement) {
	const history = z.array(z.unknown()).parse(parsedJson(row.reviewHistory));
	return JSON.stringify([
		...history,
		{
			version: row.version,
			effectiveFrom: row.effectiveFrom,
			effectiveTo: row.effectiveTo,
			terms: row.terms === null ? null : parsedJson(row.terms),
			reviewedAt: row.reviewedAt,
			reviewedBy: row.reviewedBy,
		},
	]);
}

/** The caller owns a READ COMMITTED transaction. All writers lock the Employee first. */
export async function runPayrollAgreementCommand(
	connection: PoolConnection,
	command: AgreementCommand,
	actorId: number
) {
	const db = dbFor(connection);
	const { employeeId } = command;
	const employee = await employeeForAgreement(db, employeeId, true);
	const uncopied = await uncopiedProfiles(db, employeeId);
	if (command.operation === 'copy') {
		if (uncopied.length > 0) {
			await db.insert(payrollAgreements).values(
				uncopied.map((source) => ({
					employeeId,
					legacyProfileId: source.id,
					legacySnapshot: JSON.stringify(source),
					effectiveFrom: normalizeSalaryDate(source.effective_from),
					effectiveTo: normalizeSalaryDate(source.effective_to),
					isEligible: Number(isEligibleAgreement(source)),
				}))
			);
		}
		return { operation: command.operation, copied: uncopied.length };
	}

	if (uncopied.length > 0) {
		throw new PayrollAgreementError(
			409,
			'Copy the previous Salary Profiles before saving new terms.'
		);
	}
	const { target, effectiveFrom, effectiveTo, terms } = command;
	if (effectiveTo !== null && effectiveTo < effectiveFrom) {
		throw new PayrollAgreementError(
			422,
			'End date must be on or after the start date.'
		);
	}
	if (
		employee.employment_start !== null &&
		effectiveFrom < employee.employment_start
	) {
		throw new PayrollAgreementError(
			422,
			'The agreement cannot start before employment.'
		);
	}

	const rows = await storedAgreements(db, employeeId);
	const current =
		target === null ? undefined : rows.find(({ id }) => id === target.id);
	if (
		target !== null &&
		(!current || current.version !== target.version || current.isEligible !== 1)
	) {
		throw new PayrollAgreementError(
			409,
			'This agreement is no longer editable at this version. Reload and review the latest terms.'
		);
	}
	if (
		current?.terms &&
		(current.effectiveFrom !== effectiveFrom ||
			current.effectiveTo !== effectiveTo)
	) {
		throw new PayrollAgreementError(
			409,
			'Reviewed dates cannot be changed. Record a dated revision instead.'
		);
	}

	const prospectiveStart = currentMonthStart(serverPayrollDate());
	if (
		!current &&
		rows.some(({ isEligible }) => isEligible === 1) &&
		(effectiveFrom < prospectiveStart || !effectiveFrom.endsWith('-01'))
	) {
		throw new PayrollAgreementError(
			422,
			'A revision must start on a current or future month boundary.'
		);
	}

	const overlaps = rows.filter(
		(row) =>
			row.isEligible === 1 &&
			row.id !== current?.id &&
			(effectiveTo === null ||
				row.effectiveFrom === null ||
				row.effectiveFrom <= effectiveTo) &&
			(row.effectiveTo === null || effectiveFrom <= row.effectiveTo)
	);
	const prior = overlaps.length === 1 ? overlaps[0] : undefined;
	const predecessor =
		!current &&
		prior?.terms &&
		prior.effectiveTo === null &&
		prior.effectiveFrom !== null &&
		prior.effectiveFrom < effectiveFrom
			? prior
			: undefined;
	if (overlaps.length > 0 && !predecessor) {
		throw new PayrollAgreementError(
			409,
			'These dates overlap another agreement. Review the agreement dates first.'
		);
	}
	await assertRangeUnused(
		db,
		employeeId,
		effectiveFrom,
		predecessor ? null : effectiveTo
	);

	if (predecessor) {
		await db
			.update(payrollAgreements)
			.set({
				effectiveTo: previousSalaryDay(effectiveFrom),
				version: predecessor.version + 1,
				reviewHistory: historyWithCurrent(predecessor),
			})
			.where(eq(payrollAgreements.id, predecessor.id));
	}

	const reviewed = {
		effectiveFrom,
		effectiveTo,
		terms: JSON.stringify(terms),
		reviewedBy: actorId,
		reviewedAt: sql`UTC_TIMESTAMP(3)`,
	};
	if (current) {
		await db
			.update(payrollAgreements)
			.set({
				...reviewed,
				version: current.version + 1,
				reviewHistory:
					current.terms === null
						? jsonText(current.reviewHistory)
						: historyWithCurrent(current),
			})
			.where(eq(payrollAgreements.id, current.id));
	} else {
		await db
			.insert(payrollAgreements)
			.values({ ...reviewed, employeeId, isEligible: 1 });
	}
	return { operation: command.operation };
}
