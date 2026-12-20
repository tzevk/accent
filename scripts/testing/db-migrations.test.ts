// @vitest-environment node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import { readDrizzleMigrationStatus } from '../db-migrations.ts';
import {
	assertPayrollHardeningPreflight,
	inspectPayrollHardeningPreflight,
	PAYROLL_HARDENING_CHECK_NAMES,
	PAYROLL_HARDENING_UNIQUE_KEY_NAMES,
} from '../payroll-hardening-preflight.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MANIFEST_PATH = path.join(PROJECT_ROOT, 'drizzle/history/manifest.json');
const canonical: string[] = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
const presence = '20261027120000_user_presence_last_active_seen.js';
const linkRepairs = '20261028110000_user_account_link_repairs.ts';
const employeeLinks = '20261028120000_user_account_employee_links.ts';
const exceptionStart = canonical.indexOf(presence);
const knownProductionOrder = [...canonical];
knownProductionOrder.splice(
	exceptionStart,
	3,
	linkRepairs,
	employeeLinks,
	presence
);

const knownTestOrder = [...canonical];
knownTestOrder.splice(48, 3, canonical[50], canonical[48], canonical[49]);
knownTestOrder.splice(
	knownTestOrder.indexOf('20261104100000_ticket_department_email_routing.ts'),
	1
);

interface FakeLedgerRow extends RowDataPacket {
	hash: string;
	created_at: number;
}

function statusConnection({
	legacyNames,
	ledgerRows = [],
	ledgerExists = false,
}: {
	legacyNames: string[];
	ledgerRows?: FakeLedgerRow[];
	ledgerExists?: boolean;
}) {
	const tables: RowDataPacket[] = [
		{ TABLE_NAME: 'knex_migrations', TABLE_TYPE: 'BASE TABLE' },
	];
	if (ledgerExists) {
		tables.push({
			TABLE_NAME: '__drizzle_migrations',
			TABLE_TYPE: 'BASE TABLE',
		});
	}
	let call = 0;
	const query = vi.fn(async () => {
		call += 1;
		if (call === 1) return [tables] as [RowDataPacket[], unknown];
		if (ledgerExists && call === 2)
			return [ledgerRows] as [RowDataPacket[], unknown];
		return [legacyNames.map((name) => ({ name }))] as [
			RowDataPacket[],
			unknown,
		];
	});
	return { connection: { query } as unknown as Connection, query };
}

function preflightConnection({
	checks = {},
	duplicates = {},
}: {
	checks?: Record<string, unknown>;
	duplicates?: Record<string, { groups?: unknown; rows?: unknown } | null>;
} = {}) {
	const query = vi.fn(async (statement: string) => {
		if (statement.includes('FROM `employee_salary_profile`')) {
			const row: Record<string, unknown> = {};
			for (const name of PAYROLL_HARDENING_CHECK_NAMES) {
				row[name] = name in checks ? checks[name] : 0;
			}
			return [[row], []] as [RowDataPacket[], unknown];
		}
		if (statement.includes('FROM `employees`')) {
			const rows: RowDataPacket[] = [];
			for (const name of PAYROLL_HARDENING_UNIQUE_KEY_NAMES) {
				if (name in duplicates && duplicates[name] === null) {
					continue;
				}
				const result = duplicates[name] ?? {};
				rows.push({
					key_name: name,
					duplicate_groups: 'groups' in result ? result.groups : 0,
					duplicate_rows: 'rows' in result ? result.rows : 0,
				});
			}
			return [rows, []] as [RowDataPacket[], unknown];
		}
		throw new Error(`Unexpected preflight query: ${statement}`);
	});
	return { connection: { query } as unknown as Connection, query };
}

function firstHistoricalLedgerRow(): FakeLedgerRow {
	const sourceName = canonical[0].replace(/\.(?:js|ts)$/, '.ts');
	const source = readFileSync(
		path.join(PROJECT_ROOT, 'drizzle/history', sourceName)
	);
	return {
		hash: createHash('sha256').update(source).digest('hex'),
		created_at: 1,
	};
}

describe('readDrizzleMigrationStatus legacy adoption', () => {
	it('accepts a canonical partial prefix', async () => {
		const legacyNames = canonical.slice(0, 12);
		const { connection } = statusConnection({ legacyNames });

		await expect(
			readDrizzleMigrationStatus(connection, PROJECT_ROOT)
		).resolves.toMatchObject({
			ledgerExists: false,
			applied: 0,
			legacyApplied: 12,
		});
	});

	it('accepts only the known complete production permutation', async () => {
		const { connection } = statusConnection({
			legacyNames: knownProductionOrder,
		});

		await expect(
			readDrizzleMigrationStatus(connection, PROJECT_ROOT)
		).resolves.toMatchObject({
			ledgerExists: false,
			applied: 0,
			legacyApplied: 68,
		});
	});

	it('recognizes all 67 recorded rows of the known test ledger', async () => {
		const { connection } = statusConnection({ legacyNames: knownTestOrder });
		await expect(
			readDrizzleMigrationStatus(connection, PROJECT_ROOT)
		).resolves.toMatchObject({
			ledgerExists: false,
			applied: 0,
			legacyApplied: 67,
		});
	});

	it.each([
		{
			label: 'the known test ledger with another row missing',
			names: knownTestOrder.slice(1),
		},
		{
			label: 'the known test ledger with a different gap',
			names: knownTestOrder.map((name, index) =>
				index === 0 ? '20261104100000_ticket_department_email_routing.ts' : name
			),
		},
		{
			label: 'another full-ledger permutation',
			names: (() => {
				const names = [...canonical];
				[names[0], names[1]] = [names[1], names[0]];
				return names;
			})(),
		},
		{
			label: 'the known permutation with another row moved',
			names: (() => {
				const names = [...knownProductionOrder];
				[names[0], names[1]] = [names[1], names[0]];
				return names;
			})(),
		},
		{
			label: 'a partial ledger ending inside the exception',
			names: knownProductionOrder.slice(0, 61),
		},
		{
			label: 'a duplicate row',
			names: (() => {
				const names = [...canonical];
				names[1] = names[0];
				return names;
			})(),
		},
		{
			label: 'a gap followed by an unknown row',
			names: (() => {
				const names = [...canonical];
				names.splice(5, 1);
				names.push('20990101000000_unknown.js');
				return names;
			})(),
		},
	])('rejects $label', async ({ names }) => {
		const { connection } = statusConnection({ legacyNames: names });

		await expect(
			readDrizzleMigrationStatus(connection, PROJECT_ROOT)
		).rejects.toThrow(/Legacy Knex ledger row \d+ mismatch/);
	});

	it('keeps exact canonical Drizzle hashes and positions', async () => {
		const { connection } = statusConnection({
			legacyNames: canonical,
			ledgerExists: true,
			ledgerRows: [firstHistoricalLedgerRow()],
		});

		await expect(
			readDrizzleMigrationStatus(connection, PROJECT_ROOT)
		).resolves.toMatchObject({
			ledgerExists: true,
			applied: 1,
			legacyApplied: 68,
		});
	});

	it('rejects a noncanonical Drizzle hash even when the legacy order exception applies', async () => {
		const { connection } = statusConnection({
			legacyNames: knownProductionOrder,
			ledgerExists: true,
			ledgerRows: [{ hash: '0'.repeat(64), created_at: 1 }],
		});

		await expect(
			readDrizzleMigrationStatus(connection, PROJECT_ROOT)
		).rejects.toThrow(/Drizzle ledger row 1 mismatch/);
	});
});

describe('payroll hardening preflight', () => {
	it('accepts clean salary profile and employee data', async () => {
		const { connection, query } = preflightConnection();

		await expect(inspectPayrollHardeningPreflight(connection)).resolves.toEqual(
			{
				checks: PAYROLL_HARDENING_CHECK_NAMES.map((name) => ({
					name,
					violations: 0,
				})),
				duplicateKeys: PAYROLL_HARDENING_UNIQUE_KEY_NAMES.map((name) => ({
					name,
					duplicateGroups: 0,
					duplicateRows: 0,
				})),
			}
		);
		await expect(
			assertPayrollHardeningPreflight(connection)
		).resolves.toMatchObject({ duplicateKeys: expect.any(Array) });
		expect(query).toHaveBeenCalledTimes(4);
	});

	it('reports every failing CHECK and duplicate key with redacted counts', async () => {
		const checkNames = PAYROLL_HARDENING_CHECK_NAMES;
		const { connection } = preflightConnection({
			checks: {
				[checkNames[0]!]: 2,
				[checkNames[3]!]: '4',
				[checkNames[7]!]: 1,
			},
			duplicates: {
				uq_employees_pan_normalized: { groups: 2, rows: '5' },
				uq_employees_esi_no_normalized: { groups: 1, rows: 2 },
			},
		});

		const error = await assertPayrollHardeningPreflight(connection).catch(
			(caught: unknown) => caught
		);
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toContain(
			'Payroll hardening preflight failed before 20261217095914_salary_profile_hardening; no migration SQL was executed.'
		);
		expect(message).toContain(`${checkNames[0]}: 2 row(s)`);
		expect(message).toContain(`${checkNames[3]}: 4 row(s)`);
		expect(message).toContain(`${checkNames[7]}: 1 row(s)`);
		expect(message).toContain(
			'uq_employees_pan_normalized: 2 duplicate group(s), 5 row(s)'
		);
		expect(message).toContain(
			'uq_employees_esi_no_normalized: 1 duplicate group(s), 2 row(s)'
		);
		expect(message).not.toContain('uq_employees_smartoffice_code_normalized');
	});

	it.each([
		['missing', undefined],
		['null', null],
		['negative', -1],
		['fractional', 1.5],
		['non-numeric', 'two'],
		['unsafe', Number.MAX_SAFE_INTEGER + 1],
	])('fails closed on a %s CHECK count', async (_label, invalidCount) => {
		const { connection } = preflightConnection({
			checks: {
				[PAYROLL_HARDENING_CHECK_NAMES[0]!]: invalidCount,
			},
		});

		await expect(assertPayrollHardeningPreflight(connection)).rejects.toThrow(
			/invalid count; refusing to treat it as zero/
		);
	});

	it.each([
		[
			'omitted duplicate key result',
			{ uq_employees_pan_normalized: null },
			/omitted the result/,
		],
		[
			'inconsistent duplicate groups and rows',
			{ uq_employees_pan_normalized: { groups: 1, rows: 1 } },
			/inconsistent group and row counts/,
		],
		[
			'duplicate rows without duplicate groups',
			{ uq_employees_pan_normalized: { groups: 0, rows: 2 } },
			/inconsistent group and row counts/,
		],
		[
			'invalid duplicate group count',
			{ uq_employees_pan_normalized: { groups: 'x', rows: 0 } },
			/invalid count; refusing to treat it as zero/,
		],
	])('fails closed on %s', async (_label, duplicates, expected) => {
		const { connection } = preflightConnection({ duplicates });

		await expect(assertPayrollHardeningPreflight(connection)).rejects.toThrow(
			expected
		);
	});

	it('wraps query failures instead of assuming clean data', async () => {
		const query = vi.fn(async () => {
			throw new Error('connection lost');
		});
		const { connection } = {
			connection: { query } as unknown as Connection,
		};

		await expect(assertPayrollHardeningPreflight(connection)).rejects.toThrow(
			/Payroll hardening preflight could not read .*: connection lost/
		);
	});
});
