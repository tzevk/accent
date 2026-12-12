/**
 * Disposable MariaDB proof for the #501 payroll-agreement and submitted
 * Timesheet slices (ADR-0040).
 *
 * This script owns one throwaway database: it refuses an existing target,
 * creates it on loopback MariaDB 10.11, runs every Accent migration through
 * the shared Drizzle runner, exercises the real agreement copy/retry/review,
 * Timesheet submission, calculation-settings record/list, and the activated
 * generation wiring (`PAYROLL_FRAPPE_START_MONTH` gate,
 * `resolvePayrollGenerationActivation`, `generateActivatedPayrollSlip`)
 * code against MariaDB, then drops the database.
 * It keeps the read-only legacy `employee_salary_profile` table untouched:
 * the table definition and its synthetic rows are snapshotted before and
 * after every operation and must be identical.
 *
 * The target is read from INTEGRATION_DB_HOST, INTEGRATION_DB_PORT,
 * INTEGRATION_DB_NAME, INTEGRATION_DB_USER and INTEGRATION_DB_PASSWORD in
 * the shell (never `.env`), resolved through the existing Leads
 * integration safety resolver. Every app database branch is pinned to the
 * disposable target before any application module is imported, so the
 * shared pool used by `submitTimesheet` can only reach that database.
 * Pass `--keep` to leave the database in place for inspection.
 *
 *   node --experimental-strip-types scripts/payroll/db-proof-501.ts
 *   node --experimental-strip-types scripts/payroll/db-proof-501.ts --keep
 */

import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql, { type Connection, type PoolConnection } from 'mysql2/promise';
import type { PayrollAgreementTerms } from '../../src/lib/payroll-agreement.ts';
import {
	connectServer,
	resolveSafetyTarget,
} from '../leads-integration/support.ts';
import {
	applyDrizzleMigrations,
	readDrizzleMigrationStatus,
} from '../db-migrations.ts';

const PROJECT_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../..'
);
const KEEP = process.argv.includes('--keep');

// The safety resolver only falls back to a `.env` file for branch database
// names that are absent from the env object it is given. Supplying sentinel
// values here means this proof never reads a configured `.env`, while any
// real shell-level branch name equal to the disposable target still fails.
const SENTINEL = '__501_db_proof_sentinel_not_a_database__';

function safetyEnv(): NodeJS.ProcessEnv {
	for (const key of ['DEV_DB_NAME', 'STAGING_DB_NAME', 'PROD_DB_NAME']) {
		if (
			process.env[key] &&
			process.env[key] === process.env.INTEGRATION_DB_NAME
		) {
			throw new Error(
				`[db-proof-501] refusing target: it matches shell ${key}.`
			);
		}
	}
	return {
		NODE_ENV: 'development',
		INTEGRATION_DB_HOST: process.env.INTEGRATION_DB_HOST,
		INTEGRATION_DB_PORT: process.env.INTEGRATION_DB_PORT,
		INTEGRATION_DB_NAME: process.env.INTEGRATION_DB_NAME,
		INTEGRATION_DB_USER: process.env.INTEGRATION_DB_USER,
		INTEGRATION_DB_PASSWORD: process.env.INTEGRATION_DB_PASSWORD ?? '',
		DEV_DB_NAME: SENTINEL,
		STAGING_DB_NAME: SENTINEL,
		PROD_DB_NAME: SENTINEL,
	};
}

let resolverInstalled = false;

/** Resolve `@/...` and extensionless imports, as the salary backfill does. */
function installResolver(): void {
	if (resolverInstalled) return;
	resolverInstalled = true;
	const isFile = (candidate: string): boolean => {
		try {
			return statSync(candidate).isFile();
		} catch {
			return false;
		}
	};
	// Relative application imports omit the extension (TypeScript files,
	// and ESM `.js` files such as `payroll-calculation.js` importing
	// `./payroll-config`). The `@/` alias may also name a JavaScript
	// utility module. Specifiers from inside `node_modules` never reach
	// these branches (see the guard below), so their own resolution —
	// including CommonJS `require` handling — is untouched.
	const existingFile = (base: string, extensions: string[]): string | null => {
		if (isFile(base)) return base;
		for (const extension of extensions) {
			if (isFile(base + extension)) return base + extension;
			const indexed = path.join(base, `index${extension}`);
			if (isFile(indexed)) return indexed;
		}
		return null;
	};
	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (context.parentURL?.includes('/node_modules/')) {
				return nextResolve(specifier, context);
			}
			if (specifier.startsWith('@/')) {
				const found = existingFile(
					path.join(PROJECT_ROOT, 'src', specifier.slice(2)),
					['.ts', '.tsx', '.js']
				);
				if (found !== null)
					return nextResolve(pathToFileURL(found).href, context);
			}
			if (
				specifier.startsWith('.') &&
				path.extname(specifier) === '' &&
				typeof context.parentURL === 'string'
			) {
				const base = fileURLToPath(new URL(specifier, context.parentURL));
				const found = existingFile(base, ['.ts', '.tsx', '.js']);
				if (found !== null)
					return nextResolve(pathToFileURL(found).href, context);
			}
			return nextResolve(specifier, context);
		},
	});
}

function check(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(`[db-proof-501] ${message}`);
}

function stable(value: unknown): string {
	return JSON.stringify(value, (_key, entry: unknown) => {
		if (entry instanceof Date) return entry.toISOString();
		if (typeof entry === 'bigint') return entry.toString();
		if (Buffer.isBuffer(entry)) return { buffer: entry.toString('base64') };
		return entry;
	});
}

async function insertId(
	connection: Connection,
	sqlText: string,
	params: Array<string | number | null>
): Promise<number> {
	const [result] = await connection.execute(sqlText, params);
	const header = result as unknown as { insertId: number };
	check(
		Number.isInteger(header.insertId) && header.insertId > 0,
		'fixture insert returned no id'
	);
	return header.insertId;
}

/** Definition plus rows of the legacy table, captured with an independent reader. */
async function legacySnapshot(connection: Connection): Promise<string> {
	const [createRows] = await connection.query(
		'SHOW CREATE TABLE `employee_salary_profile`'
	);
	const [columnRows] = await connection.execute(
		`SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, EXTRA
		   FROM INFORMATION_SCHEMA.COLUMNS
		  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'employee_salary_profile'
		  ORDER BY ORDINAL_POSITION`
	);
	const [rows] = await connection.execute(
		'SELECT * FROM `employee_salary_profile` ORDER BY id ASC'
	);
	return stable({ createRows, columnRows, rows });
}

async function main(): Promise<void> {
	const target = resolveSafetyTarget(safetyEnv());
	for (const [key, value] of Object.entries(target.serverEnv)) {
		process.env[key] = value;
	}

	let poolClose: (() => Promise<void>) | null = null;
	let databaseCreated = false;
	const server = await connectServer(target);
	let reader: Connection | null = null;
	try {
		const [versionRows] = await server.execute('SELECT VERSION() AS version');
		const version = String(
			(versionRows as Array<Record<string, unknown>>)[0]?.version ?? ''
		);
		check(
			version.startsWith('10.11.'),
			`expected MariaDB 10.11, got ${version}`
		);

		const [existing] = await server.execute(
			'SELECT SCHEMA_NAME AS name FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?',
			[target.name]
		);
		check(
			(existing as unknown[]).length === 0,
			`refusing to reuse existing database ${target.name}`
		);
		await server.execute(
			`CREATE DATABASE \`${target.name}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
			[]
		);
		databaseCreated = true;
	} finally {
		await server.end();
	}

	try {
		reader = await mysql.createConnection({
			...target.reader,
			dateStrings: true,
		});

		process.stdout.write(
			`[db-proof-501] migrating ${target.name} (expect up to ~2 minutes)\n`
		);
		await applyDrizzleMigrations(reader, PROJECT_ROOT);
		const status = await readDrizzleMigrationStatus(reader, PROJECT_ROOT);
		const nativeCount = readdirSync(path.join(PROJECT_ROOT, 'drizzle'), {
			withFileTypes: true,
		}).filter(
			(entry) =>
				entry.isDirectory() && entry.name !== 'history' && entry.name !== 'meta'
		).length;
		check(status.ledgerExists, 'migration ledger missing after apply');
		check(
			status.applied === 68 + nativeCount && status.pending === 0,
			`expected ${68 + nativeCount} applied and 0 pending, got ${status.applied} applied and ${status.pending} pending`
		);
		for (const table of [
			'employee_salary_profile',
			'payroll_agreements',
			'payroll_calculation_settings',
			'employee_timesheet_submissions',
		]) {
			const [rows] = await reader.execute(
				'SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
				[table]
			);
			check(
				(rows as unknown[]).length === 1,
				`migration did not create ${table}`
			);
		}

		// Application modules load only after every branch is pinned above.
		// Install the alias resolver last, so migration loading is untouched.
		installResolver();
		const agreements =
			await import('../../src/server/payroll-agreements/index.ts');
		const submissions =
			await import('../../src/server/timesheets/submissions.ts');
		const evidence = await import('../../src/server/timesheets/evidence.ts');
		const calcInputs =
			await import('../../src/server/payroll/calculation-inputs.ts');
		const calcSettings =
			await import('../../src/server/payroll/calculation-settings.ts');
		const componentCalc =
			await import('../../src/server/payroll/component-calculation.ts');
		const database = await import('../../src/utils/database.js');
		poolClose = async () => {
			await database.closePool();
		};
		const { withDb, withTransaction } = database;

		// Synthetic fixtures, created only in the disposable database.
		const employeeId = await insertId(
			reader,
			`INSERT INTO employees (employee_id, first_name, last_name, email, hire_date, joining_date, isDelete)
			 VALUES (?, ?, ?, ?, ?, ?, 0)`,
			[
				'501PROOF1',
				'Proof',
				'Employee',
				'proof501@example.com',
				'2026-01-01',
				'2026-01-01',
			]
		);
		const actorId = await insertId(
			reader,
			`INSERT INTO users (username, password_hash, email, full_name, status, is_active, isDelete, employee_id, permissions)
			 VALUES (?, ?, ?, ?, 'active', 1, 0, ?, ?)`,
			[
				'proof501',
				'not-a-login',
				'proof501@example.com',
				'Proof Employee',
				employeeId,
				'[]',
			]
		);
		const activeProfileId = await insertId(
			reader,
			`INSERT INTO employee_salary_profile
			   (employee_id, effective_from, effective_to, is_active, cancelled_at,
			    gross_salary, employer_cost, gross, salary_type)
			 VALUES (?, '2026-01-01', NULL, 1, NULL, 600000.00, 720000.00, 600000.00, 'monthly')`,
			[employeeId]
		);
		const cancelledProfileId = await insertId(
			reader,
			`INSERT INTO employee_salary_profile
			   (employee_id, effective_from, effective_to, is_active, cancelled_at, cancelled_by, cancelled_reason,
			    gross_salary, employer_cost, gross, salary_type)
			 VALUES (?, '2025-01-01', '2025-12-31', 0, '2026-01-02 00:00:00', ?, 'proof cancellation',
			    500000.00, 600000.00, 500000.00, 'monthly')`,
			[employeeId, actorId]
		);

		const legacyBefore = await legacySnapshot(reader);

		// Agreement copy, retry, review, and retry-after-review.
		const copied = await withTransaction(
			(db: PoolConnection) =>
				agreements.runPayrollAgreementCommand(
					db,
					{ operation: 'copy', employeeId },
					actorId
				),
			{ isolation: 'READ COMMITTED' }
		);
		check(
			copied.copied === 2,
			`expected 2 copied agreements, got ${copied.copied}`
		);

		let decoded = await withDb((db: PoolConnection) =>
			agreements.readPayrollAgreements(db, employeeId)
		);
		check(
			decoded.length === 2,
			`expected 2 agreements after copy, got ${decoded.length}`
		);
		const activeCopy = decoded.find(
			(row) => row.legacyProfileId === activeProfileId
		);
		const cancelledCopy = decoded.find(
			(row) => row.legacyProfileId === cancelledProfileId
		);
		check(activeCopy !== undefined, 'active legacy profile was not copied');
		check(
			cancelledCopy !== undefined,
			'cancelled legacy profile was not copied'
		);
		check(
			activeCopy.isEligible &&
				activeCopy.terms === null &&
				activeCopy.reviewedBy === null,
			'copied active agreement must start eligible and unreviewed'
		);
		check(
			activeCopy.legacySnapshot?.id === activeProfileId &&
				activeCopy.legacySnapshot?.effective_from === '2026-01-01',
			'copied agreement lost its legacy source snapshot'
		);
		check(
			!cancelledCopy.isEligible,
			'cancelled legacy profile must copy as ineligible'
		);

		const unresolved = await withDb((db: PoolConnection) =>
			agreements.resolvePayrollAgreement(db, {
				employeeId,
				asOf: '2026-06-01',
			})
		);
		check(
			unresolved.kind === 'unreviewed' &&
				unresolved.agreementId === activeCopy.id,
			`expected unreviewed resolution before review, got ${unresolved.kind}`
		);

		const reviewedAgain = await withTransaction(
			(db: PoolConnection) =>
				agreements.runPayrollAgreementCommand(
					db,
					{ operation: 'copy', employeeId },
					actorId
				),
			{ isolation: 'READ COMMITTED' }
		);
		check(reviewedAgain.copied === 0, 'copy retry must copy nothing new');

		const terms: PayrollAgreementTerms = {
			payBasis: 'monthly',
			payStream: 'payroll',
			components: [
				{
					code: 'basic',
					kind: 'earning',
					amount: '50000.00',
					proration: 'payment_days',
				},
			],
		};
		await withTransaction(
			(db: PoolConnection) =>
				agreements.runPayrollAgreementCommand(
					db,
					{
						operation: 'review',
						employeeId,
						target: { id: activeCopy.id, version: activeCopy.version },
						effectiveFrom: '2026-01-01',
						effectiveTo: null,
						terms,
					},
					actorId
				),
			{ isolation: 'READ COMMITTED' }
		);

		decoded = await withDb((db: PoolConnection) =>
			agreements.readPayrollAgreements(db, employeeId)
		);
		const reviewed = decoded.find((row) => row.id === activeCopy.id);
		check(reviewed !== undefined, 'reviewed agreement disappeared');
		check(
			reviewed.terms?.payBasis === 'monthly' &&
				reviewed.terms.components[0]?.amount === '50000.00' &&
				reviewed.reviewedBy === actorId &&
				reviewed.reviewedAt !== null &&
				reviewed.version === activeCopy.version + 1,
			'review did not persist terms, reviewer, timestamp and version'
		);

		const resolved = await withDb((db: PoolConnection) =>
			agreements.resolvePayrollAgreement(db, {
				employeeId,
				asOf: '2026-06-01',
			})
		);
		check(
			resolved.kind === 'reviewed' &&
				resolved.agreement.legacyProfileId === activeProfileId &&
				resolved.agreement.terms.components[0]?.code === 'basic',
			`expected reviewed resolution after review, got ${resolved.kind}`
		);

		const afterReviewCopy = await withTransaction(
			(db: PoolConnection) =>
				agreements.runPayrollAgreementCommand(
					db,
					{ operation: 'copy', employeeId },
					actorId
				),
			{ isolation: 'READ COMMITTED' }
		);
		check(afterReviewCopy.copied === 0, 'copy after review must copy nothing');
		const preserved = await withDb((db: PoolConnection) =>
			agreements.readPayrollAgreements(db, employeeId)
		);
		check(
			preserved.find((row) => row.id === activeCopy.id)?.terms?.components[0]
				?.amount === '50000.00',
			'copy retry overwrote reviewed terms'
		);

		// Persisted calculation settings gate pricing: no row, no ready input.
		// The migration seeds nothing, so June blocks until a row is recorded.
		const juneBeforeSettings = await withDb((db: PoolConnection) =>
			calcInputs.readPayrollCalculationInput(db, {
				employeeId,
				month: '2026-06',
			})
		);
		check(
			juneBeforeSettings.kind === 'blocked' &&
				juneBeforeSettings.reasons.some(
					(reason) => reason.code === 'payroll_settings_missing'
				) &&
				juneBeforeSettings.evidence.calculationSettings === null,
			'June must block on missing persisted settings before any row is recorded'
		);
		// Record through the real command: named lock, transaction, overlap and
		// recorded-period checks, insert, and a required audit row naming the
		// settings entity (the extended audit enum migration must have applied).
		const settingsCommand = {
			effectiveFrom: '2026-01-01',
			effectiveTo: null,
			payrollBasedOn: 'Leave' as const,
			includeHolidaysInTotalWorkingDays: false,
			considerMarkedAttendanceOnHolidays: false,
			considerUnmarkedAttendanceAs: 'Present' as const,
			dailyWagesFractionForHalfDay: '0.5',
			rounding: 'commercial' as const,
			reason: 'db-proof-501: explicit settings recorded through the command',
		};
		const recordedSettings = await withDb((db: PoolConnection) =>
			calcSettings.recordPayrollCalculationSettings(
				db,
				settingsCommand,
				actorId
			)
		);
		const settingsId = recordedSettings.id;
		check(
			recordedSettings.recordedBy === actorId &&
				recordedSettings.reason === settingsCommand.reason,
			'settings command must attribute the row to the session actor with its reason'
		);
		const [settingsAuditRows] = await reader.execute(
			`SELECT performed_by, new_values FROM payroll_audit_logs
			  WHERE entity_type = 'payroll_calculation_settings'
			    AND entity_id = ? AND action = 'create'`,
			[settingsId]
		);
		const settingsAudit = (
			settingsAuditRows as Array<Record<string, unknown>>
		)[0];
		check(
			settingsAudit !== undefined &&
				settingsAudit.performed_by === actorId &&
				JSON.stringify(settingsAudit.new_values).includes('db-proof-501'),
			'required audit row must name the settings entity, actor, and reason'
		);
		const settingsCount = async (connection: Connection): Promise<number> => {
			const [rows] = await connection.execute(
				'SELECT COUNT(*) AS n FROM payroll_calculation_settings'
			);
			return Number((rows as Array<Record<string, unknown>>)[0]?.n ?? -1);
		};

		// An overlapping retry refuses and writes nothing.
		let overlapRefused = false;
		try {
			await withDb((db: PoolConnection) =>
				calcSettings.recordPayrollCalculationSettings(
					db,
					settingsCommand,
					actorId
				)
			);
		} catch (error) {
			overlapRefused =
				error instanceof calcSettings.PayrollCalculationSettingsError &&
				error.status === 409 &&
				error.code === 'payroll_calculation_settings_overlap';
		}
		check(
			overlapRefused && (await settingsCount(reader)) === 1,
			'overlapping settings retry must refuse with one row stored'
		);

		// A locked Payroll Run period refuses, even with no settings overlap.
		const lockedRunId = await insertId(
			reader,
			`INSERT INTO payroll_runs (month, year, run_number, status)
			 VALUES (3, 2025, 1, 'finalized')`,
			[]
		);
		let lockedRefused = false;
		try {
			await withDb((db: PoolConnection) =>
				calcSettings.recordPayrollCalculationSettings(
					db,
					{
						...settingsCommand,
						effectiveFrom: '2025-01-01',
						effectiveTo: '2025-12-31',
					},
					actorId
				)
			);
		} catch (error) {
			lockedRefused =
				error instanceof calcSettings.PayrollCalculationSettingsError &&
				error.code === 'payroll_calculation_settings_locked_period';
		}
		await reader.execute('DELETE FROM payroll_runs WHERE id = ?', [
			lockedRunId,
		]);
		check(lockedRefused, 'locked Payroll Run period must refuse settings');

		// A recorded Payroll Slip period refuses the same way.
		const recordedSlipId = await insertId(
			reader,
			`INSERT INTO payroll_slips
			   (month, employee_id, gross, da_used, basic, hra, conveyance,
			    call_allowance, other_allowances, total_earnings, pf_employee,
			    esic_employee, pt, lwf, tds, other_deductions, total_deductions,
			    net_pay, pf_employer, esic_employer, gratuity, pf_admin, edli,
			    total_employer_contributions, employer_cost)
			 VALUES ('2025-06-01', ?, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
			         0, 0, 0, 0, 0, 0, 0, 0)`,
			[employeeId]
		);
		let slipRefused = false;
		try {
			await withDb((db: PoolConnection) =>
				calcSettings.recordPayrollCalculationSettings(
					db,
					{
						...settingsCommand,
						effectiveFrom: '2025-06-01',
						effectiveTo: '2025-06-30',
					},
					actorId
				)
			);
		} catch (error) {
			slipRefused =
				error instanceof calcSettings.PayrollCalculationSettingsError &&
				error.code === 'payroll_calculation_settings_recorded_period';
		}
		await reader.execute('DELETE FROM payroll_slips WHERE id = ?', [
			recordedSlipId,
		]);
		check(slipRefused, 'recorded Payroll Slip period must refuse settings');

		// Concurrent records for one unused window: the named lock admits one
		// writer; the other then sees the committed row and refuses overlap.
		const concurrentWindow = {
			...settingsCommand,
			effectiveFrom: '2024-01-01',
			effectiveTo: '2024-12-31',
			reason: 'db-proof-501: concurrent window attempt',
		};
		const attempts = await Promise.allSettled([
			withDb((db: PoolConnection) =>
				calcSettings.recordPayrollCalculationSettings(
					db,
					concurrentWindow,
					actorId
				)
			),
			withDb((db: PoolConnection) =>
				calcSettings.recordPayrollCalculationSettings(
					db,
					concurrentWindow,
					actorId
				)
			),
		]);
		check(
			attempts.filter((attempt) => attempt.status === 'fulfilled').length ===
				1 &&
				attempts.some(
					(attempt) =>
						attempt.status === 'rejected' &&
						attempt.reason instanceof
							calcSettings.PayrollCalculationSettingsError &&
						attempt.reason.status === 409
				),
			'concurrent settings records must admit exactly one writer'
		);

		// A successor closes the sole open-ended predecessor at the day before
		// its window; earlier months keep the predecessor's provenance. The
		// successor starts in 2028 so the January 2027 sections below still
		// resolve the original row.
		const successor = await withDb((db: PoolConnection) =>
			calcSettings.recordPayrollCalculationSettings(
				db,
				{
					...settingsCommand,
					effectiveFrom: '2028-01-01',
					rounding: 'bankers',
					reason: 'db-proof-501: successor settings decision',
				},
				actorId
			)
		);
		const listedSettings = await withDb((db: PoolConnection) =>
			calcSettings.listPayrollCalculationSettings(db)
		);
		const listedPredecessor = listedSettings.find(
			(row) => row.id === settingsId
		);
		const listedSuccessor = listedSettings.find(
			(row) => row.id === successor.id
		);
		check(
			listedPredecessor?.effectiveTo === '2027-12-31' &&
				listedPredecessor.version === 2 &&
				listedPredecessor.reason ===
					'db-proof-501: explicit settings recorded through the command' &&
				listedSuccessor?.effectiveFrom === '2028-01-01' &&
				listedSuccessor.recordedBy === actorId,
			'successor must close the predecessor and list both decisions with audit attribution'
		);
		const juneAfterSettings = await withDb((db: PoolConnection) =>
			calcInputs.readPayrollCalculationInput(db, {
				employeeId,
				month: '2026-06',
			})
		);
		check(
			juneAfterSettings.kind === 'ready' &&
				juneAfterSettings.evidence.calculationSettings?.id === settingsId &&
				componentCalc
					.calculatePayrollComponents(juneAfterSettings.input)
					.grossPay.toString() === '50000',
			'June must price from the recorded settings row with its provenance'
		);

		let cancelledReviewRefused = false;
		try {
			await withTransaction(
				(db: PoolConnection) =>
					agreements.runPayrollAgreementCommand(
						db,
						{
							operation: 'review',
							employeeId,
							target: { id: cancelledCopy.id, version: cancelledCopy.version },
							effectiveFrom: '2026-01-01',
							effectiveTo: null,
							terms,
						},
						actorId
					),
				{ isolation: 'READ COMMITTED' }
			);
		} catch (error) {
			cancelledReviewRefused =
				error instanceof agreements.PayrollAgreementError &&
				error.status === 409;
		}
		check(
			cancelledReviewRefused,
			'reviewing the cancelled copy must refuse with 409'
		);

		// Submitted Timesheet evidence: active work counts, cancelled work does not.
		const activeAssignment = randomUUID();
		const cancelledLegacyAssignment = randomUUID();
		const cancelledWorkPeriodAssignment = randomUUID();
		const workPeriodAssignment = randomUUID();
		const legacyEntries = (hours: string): string =>
			JSON.stringify([
				{ date: '2026-06-15', hours: 99 },
				{ date: '2026-07-02', hours },
			]);
		for (const [id, status, entries] of [
			[activeAssignment, 'In Progress', legacyEntries('1.5')],
			[
				cancelledLegacyAssignment,
				'Cancelled',
				JSON.stringify([{ date: '2026-07-03', hours: 10 }]),
			],
			[cancelledWorkPeriodAssignment, 'Cancelled', null],
			[workPeriodAssignment, 'In Progress', null],
		] as const) {
			await reader.execute(
				`INSERT INTO user_activity_assignments
				   (id, user_id, employee_id, activity_name, status, daily_entries)
				 VALUES (?, ?, ?, 'Proof activity', ?, ?)`,
				[id, actorId, employeeId, status, entries]
			);
		}
		const julyStart = Date.parse('2026-07-01T09:00:00+05:30');
		for (const [assignmentId, hours] of [
			[workPeriodAssignment, 2],
			[cancelledWorkPeriodAssignment, 4],
		] as const) {
			await reader.execute(
				`INSERT INTO work_periods
				   (id, assignment_id, employee_id, start_ms, end_ms, date_completed, quantity)
				 VALUES (?, ?, ?, ?, ?, '2026-07-01', ?)`,
				[
					randomUUID(),
					assignmentId,
					employeeId,
					julyStart,
					julyStart + hours * 3_600_000,
					hours,
				]
			);
		}

		const july = { employeeId, month: '2026-07' };
		const beforeSubmit = await withDb((db: PoolConnection) =>
			submissions.readSubmittedTimesheet(july, db)
		);
		check(
			beforeSubmit.kind === 'missing',
			'July must be missing before submission'
		);

		const evidenceRead = await withDb((db: PoolConnection) =>
			evidence.readTimesheetEvidence(drizzle({ client: db }), july)
		);
		const evidencePayload = JSON.parse(evidenceRead.payload) as {
			legacy_entries: Array<{ assignment_id: string }>;
			work_periods: Array<{ assignment_id: string }>;
		};
		check(
			evidenceRead.payable_hours === '3.500000000',
			`expected 2 work-period hours plus 1.5 legacy hours, got ${evidenceRead.payable_hours}`
		);
		check(
			evidencePayload.legacy_entries.every(
				(entry) => entry.assignment_id === activeAssignment
			) &&
				evidencePayload.work_periods.every(
					(period) => period.assignment_id === workPeriodAssignment
				),
			'cancelled assignment evidence entered the July snapshot'
		);

		const preview = await submissions.previewTimesheet(july);
		check(preview.kind === 'ready', 'July preview must be ready');
		const firstSubmit = await submissions.submitTimesheet({
			...july,
			actorId,
			revision: preview.revision,
		});
		check(
			firstSubmit.kind === 'submitted' &&
				firstSubmit.created &&
				firstSubmit.submission.payable_hours === '3.500000000',
			'first July submission was not recorded at 3.5 hours'
		);
		const repeatSubmit = await submissions.submitTimesheet({
			...july,
			actorId,
			revision: preview.revision,
		});
		check(
			repeatSubmit.kind === 'submitted' &&
				!repeatSubmit.created &&
				repeatSubmit.submission.id === firstSubmit.submission.id,
			'same-revision resubmission must reuse the recorded version'
		);

		// Changed evidence appends version 2 instead of rewriting version 1.
		await reader.execute(
			'UPDATE user_activity_assignments SET daily_entries = ? WHERE id = ?',
			[legacyEntries('2'), activeAssignment]
		);
		const changedPreview = await submissions.previewTimesheet(july);
		check(
			changedPreview.kind === 'ready' &&
				changedPreview.payable_hours === '4.000000000',
			'changed July evidence must preview 4 hours'
		);
		const secondSubmit = await submissions.submitTimesheet({
			...july,
			actorId,
			revision: changedPreview.revision,
		});
		check(
			secondSubmit.kind === 'submitted' && secondSubmit.created,
			'changed July evidence must append a new version'
		);

		const stored = await withDb((db: PoolConnection) =>
			submissions.readSubmittedTimesheet(july, db)
		);
		check(
			stored.kind === 'submitted' &&
				stored.submission.payable_hours === '4.000000000' &&
				stored.submission.id === secondSubmit.submission.id,
			'latest July submission must roundtrip at 4 hours'
		);

		// An explicit zero is submitted, unlike a month with no submission.
		const august = { employeeId, month: '2026-08' };
		const augustBefore = await withDb((db: PoolConnection) =>
			submissions.readSubmittedTimesheet(august, db)
		);
		check(
			augustBefore.kind === 'missing',
			'August must be missing before submission'
		);
		const augustPreview = await submissions.previewTimesheet(august);
		check(
			augustPreview.kind === 'ready' &&
				augustPreview.payable_hours === '0.000000000',
			'August preview must be an explicit zero'
		);
		const augustSubmit = await submissions.submitTimesheet({
			...august,
			actorId,
			revision: augustPreview.revision,
		});
		check(
			augustSubmit.kind === 'submitted' &&
				augustSubmit.submission.payable_hours === '0.000000000',
			'August zero submission was not recorded'
		);
		const augustAfter = await withDb((db: PoolConnection) =>
			submissions.readSubmittedTimesheet(august, db)
		);
		check(
			augustAfter.kind === 'submitted' &&
				augustAfter.submission.payable_hours === '0.000000000',
			'August explicit zero must read back as submitted, not missing'
		);
		const september = await withDb((db: PoolConnection) =>
			submissions.readSubmittedTimesheet({ employeeId, month: '2026-09' }, db)
		);
		check(september.kind === 'missing', 'September must stay missing');

		// Hourly pricing: a dated hourly revision naming its wage component
		// prices from January 2027 submitted Payable Hours (10h), not logs.
		await reader.execute(
			'UPDATE user_activity_assignments SET daily_entries = ? WHERE id = ?',
			[JSON.stringify([{ date: '2027-01-15', hours: 10 }]), activeAssignment]
		);
		const january = { employeeId, month: '2027-01' };
		const januaryPreview = await submissions.previewTimesheet(january);
		check(
			januaryPreview.kind === 'ready' &&
				januaryPreview.payable_hours === '10.000000000',
			'January 2027 preview must be 10 submitted hours'
		);
		const januarySubmit = await submissions.submitTimesheet({
			...january,
			actorId,
			revision: januaryPreview.revision,
		});
		check(
			januarySubmit.kind === 'submitted' &&
				januarySubmit.submission.payable_hours === '10.000000000',
			'January 2027 submission was not recorded at 10 hours'
		);
		await withTransaction(
			(db: PoolConnection) =>
				agreements.runPayrollAgreementCommand(
					db,
					{
						operation: 'review',
						employeeId,
						target: null,
						effectiveFrom: '2027-01-01',
						effectiveTo: null,
						terms: {
							payBasis: 'hourly',
							payStream: 'payroll',
							hourlyWage: '100.00',
							hourlyWageComponentCode: 'basic_wage',
							components: [
								{
									code: 'pf',
									kind: 'deduction',
									amount: '50.00',
									proration: 'fixed',
								},
							],
						},
					},
					actorId
				),
			{ isolation: 'READ COMMITTED' }
		);
		const januaryInput = await withDb((db: PoolConnection) =>
			calcInputs.readPayrollCalculationInput(db, january)
		);
		check(
			januaryInput.kind === 'ready' &&
				januaryInput.evidence.agreement.hourlyWageComponentCode ===
					'basic_wage' &&
				januaryInput.evidence.calculationSettings?.id === settingsId,
			'January 2027 hourly input must be ready with wage component and settings provenance'
		);
		if (januaryInput.kind === 'ready') {
			const januaryCalculated = componentCalc.calculatePayrollComponents(
				januaryInput.input
			);
			check(
				januaryCalculated.grossPay.toString() === '1000' &&
					januaryCalculated.netPay.toString() === '950',
				`January 2027 must price 100 wage x 10 hours less pf 50, got gross ${januaryCalculated.grossPay.toString()} net ${januaryCalculated.netPay.toString()}`
			);
		}

		// Pre-feature hourly terms stored for another Employee decode as
		// unresolved (not unavailable, not reviewed) with no guessed component.
		const legacyEmployeeId = await insertId(
			reader,
			`INSERT INTO employees (employee_id, first_name, last_name, email, hire_date, joining_date, isDelete)
			 VALUES (?, ?, ?, ?, ?, ?, 0)`,
			[
				'501PROOF2',
				'Legacy',
				'Employee',
				'legacy501@example.com',
				'2026-01-01',
				'2026-01-01',
			]
		);
		const legacyHourlyId = await insertId(
			reader,
			`INSERT INTO payroll_agreements
			   (employee_id, legacy_profile_id, legacy_snapshot, effective_from,
			    effective_to, is_eligible, terms, reviewed_by, reviewed_at, version)
			 VALUES (?, NULL, NULL, '2026-01-01', NULL, 1, ?, ?, '2026-02-01 10:00:00', 1)`,
			[
				legacyEmployeeId,
				JSON.stringify({
					payBasis: 'hourly',
					payStream: 'contract',
					hourlyWage: '250.50',
					components: [],
				}),
				actorId,
			]
		);
		const legacyResolution = await withDb((db: PoolConnection) =>
			agreements.resolvePayrollAgreement(db, {
				employeeId: legacyEmployeeId,
				asOf: '2026-06-01',
			})
		);
		check(
			legacyResolution.kind === 'unreviewed' &&
				legacyResolution.agreementId === legacyHourlyId,
			`pre-feature hourly terms must resolve unreviewed, got ${legacyResolution.kind}`
		);
		const legacyStored = await withDb((db: PoolConnection) =>
			agreements.readPayrollAgreements(db, legacyEmployeeId)
		);
		const legacyTerms = legacyStored[0]?.terms;
		check(
			legacyTerms?.payBasis === 'hourly' &&
				legacyTerms.hourlyWageComponentCode === null,
			'pre-feature hourly terms must decode with an explicit null wage component'
		);

		// Independent reads verify the stored evidence strings and versions.
		const [submissionRows] = await reader.execute(
			`SELECT month, version, payable_hours, revision, evidence
			   FROM employee_timesheet_submissions
			  WHERE employee_id = ?
			  ORDER BY month ASC, version ASC`,
			[employeeId]
		);
		const rows = submissionRows as Array<Record<string, unknown>>;
		check(
			rows.length === 4,
			`expected 4 stored submissions, got ${rows.length}`
		);
		check(
			String(rows[0]?.payable_hours) === '3.500000000' &&
				String(rows[1]?.payable_hours) === '4.000000000' &&
				String(rows[2]?.payable_hours) === '0.000000000' &&
				String(rows[3]?.payable_hours) === '10.000000000',
			'stored payable hours did not roundtrip at nine decimal places'
		);
		for (const row of rows) {
			const payload = String(row.evidence);
			const parsed = JSON.parse(payload) as {
				employee_id: unknown;
				month: unknown;
			};
			check(
				parsed.employee_id === employeeId,
				'stored evidence lost its employee'
			);
			check(
				createHash('sha256').update(payload).digest('hex') ===
					String(row.revision),
				'stored evidence does not hash to its stored revision'
			);
		}

		const [versionRows] = await reader.execute(
			`SELECT version FROM employee_timesheet_submissions
			  WHERE employee_id = ? AND month = '2026-07-01' ORDER BY version ASC`,
			[employeeId]
		);
		check(
			stable(versionRows) === stable([{ version: 1 }, { version: 2 }]),
			'July versions must be stored as versions 1 and 2'
		);

		check(
			(await legacySnapshot(reader)) === legacyBefore,
			'legacy Salary Profiles schema or rows changed during the proof'
		);

		// ── Activated generation wiring: env gate + real slip generation ──
		// Runs after the counts and legacy checks above so its fixtures
		// cannot disturb them. PAYROLL_FRAPPE_START_MONTH is read per call
		// inside resolvePayrollGenerationActivation; this script is its own
		// process, so setting it here mutates no caller environment and the
		// original value is restored before exit. Dynamic imports stay,
		// as above: application modules may only load after every database
		// branch is pinned to the disposable target.
		const generation =
			await import('../../src/server/payroll/generation-wiring.ts');
		const slipProvenance =
			await import('../../src/server/payroll/slip-provenance.ts');
		const statutoryEvidence =
			await import('../../src/server/payroll-statutory-evidence/index.ts');
		const previousStartMonth = process.env.PAYROLL_FRAPPE_START_MONTH;
		try {
			delete process.env.PAYROLL_FRAPPE_START_MONTH;
			check(
				generation.resolvePayrollFrappeStartMonth().state === 'unset',
				'proof must start from an unset activation decision'
			);
			const unsetActivation = await withDb((db: PoolConnection) =>
				generation.resolvePayrollGenerationActivation(db, '2026-08')
			);
			check(
				unsetActivation.kind === 'missing',
				'unset PAYROLL_FRAPPE_START_MONTH must keep the legacy path'
			);

			process.env.PAYROLL_FRAPPE_START_MONTH = '2026-8';
			check(
				generation.resolvePayrollFrappeStartMonth().state === 'invalid',
				'a non YYYY-MM activation decision must read as invalid'
			);
			const invalidActivation = await withDb((db: PoolConnection) =>
				generation.resolvePayrollGenerationActivation(db, '2026-08')
			);
			check(
				invalidActivation.kind === 'blocked' &&
					invalidActivation.code === 'payroll_activation_invalid',
				'malformed activation must fail closed as a named blocker'
			);

			process.env.PAYROLL_FRAPPE_START_MONTH = '2026-08';
			const preActivation = await withDb((db: PoolConnection) =>
				generation.resolvePayrollGenerationActivation(db, '2026-07')
			);
			check(
				preActivation.kind === 'missing',
				'a period before the start month must stay legacy even though recorded settings cover it'
			);
			const atStart = await withDb((db: PoolConnection) =>
				generation.resolvePayrollGenerationActivation(db, '2026-08')
			);
			check(
				atStart.kind === 'found' && atStart.startMonth === '2026-08',
				'the start month itself must activate on the recorded settings row'
			);
			check(reader !== null, 'disposable reader connection missing');
			const genReader: Connection = reader;

			const GEN_COMPANY = '501 Generation Proof Co';
			const insertGenEmployee = (
				code: string,
				first: string,
				email: string
			): Promise<number> =>
				insertId(
					genReader,
					`INSERT INTO employees
					   (employee_id, first_name, last_name, email, hire_date, joining_date, employee_type, isDelete)
					 VALUES (?, ?, 'Generation', ?, '2026-01-01', '2026-01-01', 'Payroll', 0)`,
					[code, first, email]
				);
			const monthlyGenId = await insertGenEmployee(
				'501GEN1',
				'Monthly',
				'monthly501gen@example.com'
			);
			const hourlyGenId = await insertGenEmployee(
				'501GEN2',
				'Hourly',
				'hourly501gen@example.com'
			);
			const unreviewedGenId = await insertGenEmployee(
				'501GEN3',
				'Unreviewed',
				'unreviewed501gen@example.com'
			);
			const hourlyActorId = await insertId(
				reader,
				`INSERT INTO users (username, password_hash, email, full_name, status, is_active, isDelete, employee_id, permissions)
				 VALUES (?, ?, ?, ?, 'active', 1, 0, ?, ?)`,
				[
					'proof501gen',
					'not-a-login',
					'hourly501gen@example.com',
					'Hourly Generation',
					hourlyGenId,
					'[]',
				]
			);
			const monthlyAgreementId = await insertId(
				reader,
				`INSERT INTO payroll_agreements
				   (employee_id, effective_from, is_eligible, terms, reviewed_by, reviewed_at, version)
				 VALUES (?, '2026-01-01', 1, ?, ?, '2026-01-02 10:00:00', 1)`,
				[
					monthlyGenId,
					JSON.stringify({
						payBasis: 'monthly',
						payStream: 'payroll',
						components: [
							{
								code: 'basic',
								kind: 'earning',
								amount: '40000.00',
								proration: 'fixed',
							},
							{
								code: 'hra',
								kind: 'earning',
								amount: '16000.00',
								proration: 'fixed',
							},
							{
								code: 'pf',
								kind: 'deduction',
								amount: '4800.00',
								proration: 'fixed',
							},
							{
								code: 'recovery',
								kind: 'deduction',
								amount: '200.00',
								proration: 'fixed',
							},
						],
					}),
					actorId,
				]
			);
			const hourlyAgreementId = await insertId(
				reader,
				`INSERT INTO payroll_agreements
				   (employee_id, effective_from, is_eligible, terms, reviewed_by, reviewed_at, version)
				 VALUES (?, '2026-01-01', 1, ?, ?, '2026-01-02 10:00:00', 1)`,
				[
					hourlyGenId,
					JSON.stringify({
						payBasis: 'hourly',
						payStream: 'payroll',
						hourlyWage: '200.00',
						hourlyWageComponentCode: 'basic',
						components: [],
					}),
					actorId,
				]
			);
			await insertId(
				reader,
				`INSERT INTO employee_salary_profile
				   (employee_id, effective_from, effective_to, is_active, cancelled_at,
				    gross_salary, employer_cost, gross, salary_type)
				 VALUES (?, '2026-01-01', NULL, 1, NULL, 600000.00, 720000.00, 600000.00, 'monthly')`,
				[unreviewedGenId]
			);
			// The unreviewed fixture comes from the supported copy command:
			// it stores the real legacy source pair (profile id + snapshot)
			// the `payroll_agreement_source_pair` check requires, with no
			// terms or reviewer — a genuinely unreviewed agreement.
			const unreviewedCopied = await withTransaction(
				(db: PoolConnection) =>
					agreements.runPayrollAgreementCommand(
						db,
						{ operation: 'copy', employeeId: unreviewedGenId },
						actorId
					),
				{ isolation: 'READ COMMITTED' }
			);
			check(
				unreviewedCopied.copied === 1,
				`expected 1 copied unreviewed agreement for the generation fixture, got ${unreviewedCopied.copied}`
			);
			await reader.execute(
				`INSERT INTO payroll_statutory_company_settings
					(company_key, effective_from, effective_to, settings, reviewed_by, reviewed_at, version)
				 VALUES (?, '2026-01-01', NULL, ?, ?, '2026-01-02 10:00:00', 1)`,
				[
					GEN_COMPANY,
					JSON.stringify({
						epfEnabled: false,
						esicEnabled: false,
						professionalTaxEnabled: false,
						lwfEnabled: false,
						multiCompanyEnabled: false,
					}),
					actorId,
				]
			);
			for (const genEmployeeId of [
				monthlyGenId,
				hourlyGenId,
				unreviewedGenId,
			]) {
				await reader.execute(
					`INSERT INTO payroll_statutory_employee_eligibility
						(employee_id, effective_from, effective_to, eligibility, reviewed_by, reviewed_at, version)
					 VALUES (?, '2026-01-01', NULL, ?, ?, '2026-01-02 10:00:00', 1)`,
					[
						genEmployeeId,
						JSON.stringify({
							epfApplicable: false,
							contributeOnActualPfWage: false,
							isPersonWithDisability: false,
							lwfExempted: false,
							employmentState: 'Karnataka',
							vpf: null,
						}),
						actorId,
					]
				);
			}
			// One reviewed stored selection carrying its explicit inline
			// Payroll Period: the generation reader must use these dates
			// verbatim (no caller period, no Apr-Mar derivation).
			await reader.execute(
				`INSERT INTO payroll_statutory_selections
				   (company_key, effective_from, effective_to,
				    payroll_period_start_date, payroll_period_end_date,
				    tax_slab_name, taxable_earning_codes, tds_component_code,
				    tds_precision, tds_depends_on_payment_days, component_names,
				    reviewed_by, reviewed_at, version)
				 VALUES (?, '2026-04-01', NULL, '2026-04-01', '2027-03-31',
				    'New Tax Regime: 2025-2026', JSON_ARRAY('basic'), 'INCOME_TAX',
				    2, 0,
				    JSON_OBJECT('basic', 'Basic', 'hra', 'House Rent Allowance',
				                'pf', 'Provident Fund', 'recovery', 'Recovery',
				                'basic_wage', 'Basic Wage'),
				    ?, UTC_TIMESTAMP(3), 1)`,
				[GEN_COMPANY, actorId]
			);
			// Reviewed explicit-zero opening evidence for the covered
			// history before each activated slip (never an invented
			// fallback): monthly Aug needs Apr–Jul, hourly Oct needs
			// Apr–Sep, both with an explicit zero other-incomes assertion.
			for (const { genEmployeeId, throughMonth } of [
				{ genEmployeeId: monthlyGenId, throughMonth: '2026-07-01' },
				{ genEmployeeId: hourlyGenId, throughMonth: '2026-09-01' },
			]) {
				const recordedOpening = await withTransaction(
					(db: PoolConnection) =>
						statutoryEvidence.runStatutoryPayrollEvidenceCommand(
							db,
							{
								operation: 'reviewOpeningFigures',
								employeeId: genEmployeeId,
								fiscalYearStart: '2026-04-01',
								target: null,
								openings: {
									taxableEarningsOpening: {
										amount: '0',
										coversFromMonth: '2026-04-01',
										coversThroughMonth: throughMonth,
									},
									taxDeductedOpening: {
										amount: '0',
										coversFromMonth: '2026-04-01',
										coversThroughMonth: throughMonth,
									},
									professionalTaxOpening: null,
									otherIncomes: '0',
								},
							},
							actorId
						),
					{ isolation: 'READ COMMITTED' }
				);
				check(
					recordedOpening.id > 0,
					`opening record for employee ${genEmployeeId} was not recorded`
				);
			}

			const legacyBeforeGeneration = await legacySnapshot(reader);
			const countBy = async (
				sqlText: string,
				params: Array<string | number>
			): Promise<number> => {
				const [rows] = await genReader.execute(sqlText, params);
				return Number((rows as Array<Record<string, unknown>>)[0]?.n ?? -1);
			};
			const slipRowOf = async (
				slipId: number
			): Promise<Record<string, unknown>> => {
				const [rows] = await genReader.execute(
					`SELECT month, employee_id, basic, hra, other_allowances, pf_employee,
					        other_deductions, tds, total_earnings, total_deductions,
					        net_pay, total_employer_contributions, employer_cost,
					        payment_status, salary_profile_id, salary_profile_source,
					        salary_type
					   FROM payroll_slips WHERE id = ?`,
					[slipId]
				);
				const slipRows = rows as Array<Record<string, unknown>>;
				const row = slipRows[0];
				check(row !== undefined, `payroll slip ${slipId} was not persisted`);
				return row;
			};
			const generateOne = (genEmployeeId: number, month: string) =>
				withTransaction(
					(db: PoolConnection) =>
						generation.generateActivatedPayrollSlip(db, genEmployeeId, month, {
							actorId,
						}),
					{ isolation: 'READ COMMITTED' }
				);

			// The pre-activation legacy gate: activated generation refuses
			// and writes nothing; the legacy calculator path applies.
			let legacyGateRefused = false;
			try {
				await generateOne(monthlyGenId, '2026-07');
			} catch (error) {
				legacyGateRefused =
					error instanceof Error &&
					error.message.includes('legacy calculator path');
			}
			check(
				legacyGateRefused &&
					(await countBy(
						`SELECT COUNT(*) AS n FROM payroll_slips
						  WHERE employee_id = ? AND month = '2026-07-01'`,
						[monthlyGenId]
					)) === 0 &&
					(await countBy(
						`SELECT COUNT(*) AS n FROM employee_salary_payroll_use
						  WHERE employee_id = ? AND month = '2026-07-01'`,
						[monthlyGenId]
					)) === 0,
				'pre-activation generation must refuse as legacy and write no slip or use row'
			);

			// Activated monthly: full agreed fixed pay with no submitted
			// Timesheet at all (no worked hours prices nothing away).
			const monthlyBeforeSubmit = await withDb((db: PoolConnection) =>
				submissions.readSubmittedTimesheet(
					{ employeeId: monthlyGenId, month: '2026-08' },
					db
				)
			);
			check(
				monthlyBeforeSubmit.kind === 'missing',
				'activated monthly fixture must have no submitted Timesheet'
			);
			const monthlyCreated = await generateOne(monthlyGenId, '2026-08');
			check(
				monthlyCreated.kind === 'created' &&
					monthlyCreated.month === '2026-08-01',
				`activated monthly generation must create the start-month slip, got ${monthlyCreated.kind === 'blocked' ? JSON.stringify(monthlyCreated.blocked) : monthlyCreated.kind}`
			);
			const monthlySlipId =
				monthlyCreated.kind === 'created' ? monthlyCreated.slipId : 0;
			check(monthlySlipId > 0, 'activated monthly slip id missing');
			const monthlySlip = await slipRowOf(monthlySlipId);
			check(
				String(monthlySlip.basic) === '40000.00' &&
					String(monthlySlip.hra) === '16000.00' &&
					String(monthlySlip.total_earnings) === '56000.00' &&
					String(monthlySlip.pf_employee) === '4800.00' &&
					String(monthlySlip.other_deductions) === '200.00' &&
					String(monthlySlip.tds) === '0.00' &&
					String(monthlySlip.total_deductions) === '5000.00' &&
					String(monthlySlip.net_pay) === '51000.00' &&
					String(monthlySlip.total_employer_contributions) === '0.00' &&
					String(monthlySlip.employer_cost) === '56000.00' &&
					String(monthlySlip.payment_status) === 'pending' &&
					String(monthlySlip.salary_profile_source) === 'payroll_agreements' &&
					String(monthlySlip.salary_type) === 'monthly' &&
					String(monthlySlip.month).slice(0, 10) === '2026-08-01' &&
					Number(monthlySlip.salary_profile_id) === monthlyAgreementId,
				'activated monthly slip must persist the full agreed fixed pay'
			);
			const monthlyProvenance = await withDb((db: PoolConnection) =>
				slipProvenance.readPayrollSlipProvenanceBySlipId(db, monthlySlipId)
			);
			check(
				monthlyProvenance !== null &&
					monthlyProvenance.payload.payBasis === 'monthly' &&
					monthlyProvenance.payload.agreement.agreementId ===
						monthlyAgreementId &&
					monthlyProvenance.payload.submittedTimesheet.state === 'missing' &&
					monthlyProvenance.payload.totals.grossPay === '56000' &&
					monthlyProvenance.payload.totals.netPay === '51000' &&
					monthlyProvenance.recordedBy === actorId,
				'activated monthly provenance must name the agreement, missing Timesheet, totals, and actor'
			);
			check(
				(await countBy(
					`SELECT COUNT(*) AS n FROM payroll_slip_provenance
					  WHERE slip_id = ?`,
					[monthlySlipId]
				)) === 1 &&
					(await countBy(
						`SELECT COUNT(*) AS n FROM employee_salary_payroll_use
						  WHERE employee_id = ? AND month = '2026-08-01'`,
						[monthlyGenId]
					)) === 1,
				'activated monthly slip must persist exactly one provenance and one durable use row'
			);
			const monthlySlipBefore = stable(await slipRowOf(monthlySlipId));

			const monthlyDuplicate = await generateOne(monthlyGenId, '2026-08');
			check(
				monthlyDuplicate.kind === 'already_exists',
				're-running activated generation must report already_exists'
			);
			check(
				stable(await slipRowOf(monthlySlipId)) === monthlySlipBefore &&
					(await countBy(
						`SELECT COUNT(*) AS n FROM payroll_slips
						  WHERE employee_id = ? AND month = '2026-08-01'`,
						[monthlyGenId]
					)) === 1,
				'duplicate activated generation must leave the prior slip figures immutable'
			);

			// Post-activation hourly: missing submission blocks by name.
			const hourlyMissingRead = await withDb((db: PoolConnection) =>
				submissions.readSubmittedTimesheet(
					{ employeeId: hourlyGenId, month: '2026-09' },
					db
				)
			);
			check(
				hourlyMissingRead.kind === 'missing',
				'hourly missing fixture must start with no submission'
			);
			const hourlyMissing = await generateOne(hourlyGenId, '2026-09');
			check(
				hourlyMissing.kind === 'blocked' &&
					hourlyMissing.blocked.some(
						(entry) => entry.code === 'submitted_timesheet_missing'
					) &&
					(await countBy(
						`SELECT COUNT(*) AS n FROM payroll_slips
						  WHERE employee_id = ? AND month = '2026-09-01'`,
						[hourlyGenId]
					)) === 0,
				'hourly generation without a submitted Timesheet must block as submitted_timesheet_missing and write nothing'
			);

			// Post-activation hourly: an explicit submitted zero creates a
			// zero slip (submitted zero is evidence, missing is not).
			const octoberPreview = await submissions.previewTimesheet({
				employeeId: hourlyGenId,
				month: '2026-10',
			});
			check(
				octoberPreview.kind === 'ready' &&
					octoberPreview.payable_hours === '0.000000000',
				'October hourly preview must be an explicit zero'
			);
			const octoberSubmit = await submissions.submitTimesheet({
				employeeId: hourlyGenId,
				month: '2026-10',
				actorId: hourlyActorId,
				revision: octoberPreview.revision,
			});
			check(
				octoberSubmit.kind === 'submitted' &&
					octoberSubmit.submission.payable_hours === '0.000000000',
				'October explicit zero submission was not recorded'
			);
			const hourlyZero = await generateOne(hourlyGenId, '2026-10');
			check(
				hourlyZero.kind === 'created',
				`hourly generation on a submitted zero must create a slip: ${hourlyZero.kind === 'blocked' ? JSON.stringify(hourlyZero.blocked) : hourlyZero.kind}`
			);
			const hourlySlipId =
				hourlyZero.kind === 'created' ? hourlyZero.slipId : 0;
			check(hourlySlipId > 0, 'hourly zero slip id missing');
			const hourlySlip = await slipRowOf(hourlySlipId);
			check(
				String(hourlySlip.total_earnings) === '0.00' &&
					String(hourlySlip.total_deductions) === '0.00' &&
					String(hourlySlip.net_pay) === '0.00' &&
					String(hourlySlip.employer_cost) === '0.00' &&
					String(hourlySlip.salary_type) === 'hourly' &&
					Number(hourlySlip.salary_profile_id) === hourlyAgreementId,
				'submitted-zero hourly slip must persist zero totals from the hourly agreement'
			);
			const hourlyProvenance = await withDb((db: PoolConnection) =>
				slipProvenance.readPayrollSlipProvenanceBySlipId(db, hourlySlipId)
			);
			check(
				hourlyProvenance !== null &&
					hourlyProvenance.payload.payBasis === 'hourly' &&
					hourlyProvenance.payload.submittedTimesheet.state === 'submitted' &&
					hourlyProvenance.payload.submittedTimesheet.payableHours ===
						'0.000000000' &&
					hourlyProvenance.payload.totals.grossPay === '0',
				'hourly provenance must record the submitted zero hours verbatim'
			);
			check(
				(await countBy(
					`SELECT COUNT(*) AS n FROM employee_salary_payroll_use
					  WHERE employee_id = ? AND month = '2026-10-01'`,
					[hourlyGenId]
				)) === 1,
				'submitted-zero hourly slip must persist its durable use row'
			);

			// Blocked unreviewed evidence: a roster candidate whose only
			// agreement is unreviewed blocks by name and writes nothing.
			const unreviewed = await generateOne(unreviewedGenId, '2026-11');
			check(
				unreviewed.kind === 'blocked' &&
					unreviewed.blocked.some(
						(entry) => entry.code === 'agreement_unreviewed'
					) &&
					(await countBy(
						`SELECT COUNT(*) AS n FROM payroll_slips
						  WHERE employee_id = ? AND month = '2026-11-01'`,
						[unreviewedGenId]
					)) === 0 &&
					(await countBy(
						`SELECT COUNT(*) AS n FROM employee_salary_payroll_use
						  WHERE employee_id = ? AND month = '2026-11-01'`,
						[unreviewedGenId]
					)) === 0,
				'unreviewed agreement evidence must block generation by name and write nothing'
			);

			check(
				stable(await slipRowOf(monthlySlipId)) === monthlySlipBefore,
				'prior activated slip figures changed during later generation attempts'
			);
			check(
				(await legacySnapshot(reader)) === legacyBeforeGeneration,
				'activated generation changed the legacy Salary Profiles definition or rows'
			);
		} finally {
			if (previousStartMonth === undefined) {
				delete process.env.PAYROLL_FRAPPE_START_MONTH;
			} else {
				process.env.PAYROLL_FRAPPE_START_MONTH = previousStartMonth;
			}
		}

		process.stdout.write(
			`${JSON.stringify(
				{
					command: 'db-proof-501',
					target: { database: target.name, loopback: true },
					migrations: { applied: status.applied, pending: status.pending },
					checks: {
						legacyTableUntouched: true,
						agreementCopyRetryReview: true,
						cancelledAgreementReviewRefused: true,
						cancelledAssignmentEvidenceExcluded: true,
						submittedTimesheetRoundtrip: true,
						explicitZeroSubmission: true,
						persistedSettingsGateAndPrice: true,
						legacyHourlyTermsUnresolved: true,
						hourlyWageComponentPriced: true,
						activationBoundaryGate: true,
						activatedMonthlyFullPayWithoutHours: true,
						activatedHourlyZeroVersusMissing: true,
						unreviewedEvidenceBlocked: true,
						activatedSlipProvenanceAndUsePersisted: true,
						priorSlipImmutableThroughGeneration: true,
					},
					employeeId,
					legacyProfileIds: [activeProfileId, cancelledProfileId],
				},
				null,
				2
			)}\n`
		);
	} finally {
		if (poolClose !== null) await poolClose();
		if (reader !== null) await reader.end();
		if (databaseCreated && !KEEP) {
			const drop = await connectServer(target);
			try {
				await drop.execute(`DROP DATABASE IF EXISTS \`${target.name}\``, []);
				process.stdout.write(
					`[db-proof-501] dropped disposable database ${target.name}\n`
				);
			} finally {
				await drop.end();
			}
		} else if (databaseCreated) {
			process.stdout.write(
				`[db-proof-501] kept disposable database ${target.name}\n`
			);
		}
	}
}

main().catch((error: unknown) => {
	const detail =
		error instanceof Error ? (error.stack ?? error.message) : String(error);
	process.stderr.write(`${detail}\n`);
	let cause: unknown = error instanceof Error ? error.cause : undefined;
	while (cause !== undefined) {
		process.stderr.write(
			`[db-proof-501] cause: ${cause instanceof Error ? cause.message : String(cause)}\n`
		);
		cause = cause instanceof Error ? cause.cause : undefined;
	}
	process.exitCode = 1;
});
