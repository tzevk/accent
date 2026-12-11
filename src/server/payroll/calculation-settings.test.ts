import type { PoolConnection } from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { payrollAuditRows } from '@/app/api/payroll/audit-rows';
import {
	listPayrollCalculationSettings,
	PayrollCalculationSettingsError,
	payrollCalculationSettingsCommandSchema,
	recordPayrollCalculationSettings,
	selectPayrollCalculationSettings,
	type StoredPayrollCalculationSettingsRow,
} from './calculation-settings';

function row(
	overrides: Partial<StoredPayrollCalculationSettingsRow> = {}
): StoredPayrollCalculationSettingsRow {
	return {
		id: 1,
		version: 1,
		effectiveFrom: '2026-01-01',
		effectiveTo: null,
		payrollBasedOn: 'Leave',
		includeHolidaysInTotalWorkingDays: 0,
		considerMarkedAttendanceOnHolidays: 1,
		considerUnmarkedAttendanceAs: 'Present',
		dailyWagesFractionForHalfDay: '0.500000000',
		rounding: 'commercial',
		...overrides,
	};
}

describe('selectPayrollCalculationSettings', () => {
	it('returns the single covering row with normalized explicit values and provenance', () => {
		const resolution = selectPayrollCalculationSettings([row()], '2026-02-01');

		expect(resolution).toEqual({
			kind: 'found',
			settings: {
				payrollBasedOn: 'Leave',
				includeHolidaysInTotalWorkingDays: false,
				considerMarkedAttendanceOnHolidays: true,
				considerUnmarkedAttendanceAs: 'Present',
				dailyWagesFractionForHalfDay: '0.5',
				rounding: 'commercial',
			},
			provenance: {
				id: 1,
				version: 1,
				effectiveFrom: '2026-01-01',
				effectiveTo: null,
			},
		});
	});

	it('is missing when no row covers the date, never a nearest-row guess', () => {
		expect(
			selectPayrollCalculationSettings(
				[row({ effectiveFrom: '2026-03-01' })],
				'2026-02-01'
			).kind
		).toBe('missing');
		expect(
			selectPayrollCalculationSettings(
				[row({ effectiveTo: '2026-01-31' })],
				'2026-02-01'
			).kind
		).toBe('missing');
		expect(selectPayrollCalculationSettings([], '2026-02-01').kind).toBe(
			'missing'
		);
	});

	it('is ambiguous when two rows cover the date instead of picking a winner', () => {
		const resolution = selectPayrollCalculationSettings(
			[row(), row({ id: 2, version: 2, effectiveFrom: '2026-02-01' })],
			'2026-02-01'
		);

		expect(resolution).toMatchObject({
			kind: 'ambiguous',
			settingsIds: [1, 2],
		});
	});

	it('names invalid fields on the covering row and preserves the raw candidate', () => {
		const rounding = selectPayrollCalculationSettings(
			[row({ rounding: 'nearest' })],
			'2026-02-01'
		);
		expect(rounding).toMatchObject({
			kind: 'invalid',
			fields: ['rounding'],
			provenance: { id: 1, version: 1 },
		});
		if (rounding.kind === 'invalid') {
			expect(rounding.candidate?.rounding).toBe('nearest');
		}

		const fraction = selectPayrollCalculationSettings(
			[row({ dailyWagesFractionForHalfDay: '1.5' })],
			'2026-02-01'
		);
		expect(fraction).toMatchObject({
			kind: 'invalid',
			fields: ['dailyWagesFractionForHalfDay'],
		});

		const boolean = selectPayrollCalculationSettings(
			[row({ includeHolidaysInTotalWorkingDays: 2 })],
			'2026-02-01'
		);
		expect(boolean).toMatchObject({
			kind: 'invalid',
			fields: ['includeHolidaysInTotalWorkingDays'],
		});
	});

	it('ignores invalid fields on rows that do not cover the date', () => {
		const resolution = selectPayrollCalculationSettings(
			[
				row(),
				row({
					id: 2,
					effectiveFrom: '2027-01-01',
					rounding: 'nearest',
				}),
			],
			'2026-02-01'
		);

		expect(resolution.kind).toBe('found');
	});

	it('fails closed when a row date cannot prove whether it covers the date', () => {
		const resolution = selectPayrollCalculationSettings(
			[row({ effectiveFrom: '2026-02-30' })],
			'2026-02-01'
		);

		expect(resolution).toMatchObject({
			kind: 'invalid',
			fields: ['effectiveFrom'],
			candidate: null,
		});
	});

	it('rejects an invalid as-of date', () => {
		expect(() =>
			selectPayrollCalculationSettings([row()], '2026-02-30')
		).toThrow(/as-of/);
	});
});

const validCommand = {
	effectiveFrom: '2027-01-01',
	effectiveTo: null,
	payrollBasedOn: 'Leave',
	includeHolidaysInTotalWorkingDays: false,
	considerMarkedAttendanceOnHolidays: true,
	considerUnmarkedAttendanceAs: 'Present',
	dailyWagesFractionForHalfDay: '0.500000',
	rounding: 'bankers-legacy',
	reason: '  Reviewed against the pinned Frappe bench  ',
} as const;

describe('payrollCalculationSettingsCommandSchema', () => {
	it('accepts one explicit window and normalizes the fraction and reason', () => {
		const parsed = payrollCalculationSettingsCommandSchema.parse(validCommand);

		expect(parsed).toEqual({
			...validCommand,
			dailyWagesFractionForHalfDay: '0.5',
			reason: 'Reviewed against the pinned Frappe bench',
		});
	});

	it('accepts a numeric fraction with the reader semantics', () => {
		const parsed = payrollCalculationSettingsCommandSchema.parse({
			...validCommand,
			dailyWagesFractionForHalfDay: 0.5,
		});

		expect(parsed.dailyWagesFractionForHalfDay).toBe('0.5');
	});

	it('rejects every missing field instead of defaulting it', () => {
		for (const key of Object.keys(validCommand)) {
			const incomplete: Record<string, unknown> = { ...validCommand };
			delete incomplete[key];

			expect(
				payrollCalculationSettingsCommandSchema.safeParse(incomplete).success,
				key
			).toBe(false);
		}
	});

	it.each([
		['invalid start day', { effectiveFrom: '2027-02-30' }],
		['invalid end day', { effectiveTo: '2027-13-01' }],
		['end before start', { effectiveTo: '2026-12-31' }],
		['unknown payroll basis', { payrollBasedOn: 'Monthly' }],
		['non-boolean holiday flag', { includeHolidaysInTotalWorkingDays: 0 }],
		[
			'non-boolean marked-attendance flag',
			{ considerMarkedAttendanceOnHolidays: 'true' },
		],
		['unknown unmarked handling', { considerUnmarkedAttendanceAs: 'Leave' }],
		['fraction above one', { dailyWagesFractionForHalfDay: '1.5' }],
		['fraction below zero', { dailyWagesFractionForHalfDay: '-0.5' }],
		['non-decimal fraction', { dailyWagesFractionForHalfDay: 'half' }],
		['unknown rounding', { rounding: 'nearest' }],
		['blank reason', { reason: '   ' }],
		['client-supplied performer', { performedBy: 999 }],
		['client-supplied version', { version: 2 }],
	])('rejects %s', (_label, override) => {
		expect(
			payrollCalculationSettingsCommandSchema.safeParse({
				...validCommand,
				...override,
			}).success
		).toBe(false);
	});
});

/** Drizzle sends `{ sql, ... }` plus params to `connection.query`; the payroll
 * audit writer calls `connection.execute` with text. Queue Drizzle answers in
 * statement order and record both channels. */
function fakeConnection(responses: readonly unknown[]) {
	const sqlCalls: Array<{ sql: string; params: readonly unknown[] }> = [];
	const queue = [...responses];
	const rawExecute = vi.fn(async () => [{ insertId: 0, affectedRows: 1 }, []]);
	const query = vi.fn(async (input: unknown, params?: unknown) => {
		if (typeof input === 'string') return [[], []];
		const next = queue.shift();
		sqlCalls.push({
			sql: (input as { sql: string }).sql,
			params: (params as unknown[] | undefined) ?? [],
		});
		if (next instanceof Error) throw next;
		if (next === undefined) throw new Error('fake connection queue exhausted');
		return next;
	});
	const beginTransaction = vi.fn(async () => undefined);
	const commit = vi.fn(async () => undefined);
	const rollback = vi.fn(async () => undefined);
	const connection = {
		query,
		execute: rawExecute,
		beginTransaction,
		commit,
		rollback,
	} as unknown as PoolConnection;
	return {
		connection,
		sqlCalls,
		rawExecute,
		query,
		beginTransaction,
		commit,
		rollback,
	};
}

const lockAcquired = [[{ acquired: 1 }], []];
const lockReleased = [[{ acquired: 1 }], []];

const storedSettingsRow = (overrides: Record<string, unknown> = {}) => ({
	id: 3,
	version: 2,
	effective_from: '2026-01-01',
	effective_to: '2026-12-31',
	payroll_based_on: 'Leave',
	include_holidays_in_total_working_days: 0,
	consider_marked_attendance_on_holidays: 1,
	consider_unmarked_attendance_as: 'Present',
	daily_wages_fraction_for_half_day: '0.500000000',
	rounding: 'bankers-legacy',
	...overrides,
});

describe('recordPayrollCalculationSettings', () => {
	it('records the first settings row under the named lock, in one transaction, with a required audit row', async () => {
		const fake = fakeConnection([
			lockAcquired,
			[[], []], // no stored settings yet (racy first insert is serialized by the lock)
			[[], []], // no locked Payroll Run in the window
			[[], []], // no recorded Payroll Slip in the window
			[{ insertId: 11, affectedRows: 1 }, []],
			lockReleased,
		]);

		const recorded = await recordPayrollCalculationSettings(
			fake.connection,
			validCommand,
			9
		);

		expect(recorded).toEqual({
			id: 11,
			version: 1,
			effectiveFrom: '2027-01-01',
			effectiveTo: null,
			payrollBasedOn: 'Leave',
			includeHolidaysInTotalWorkingDays: false,
			considerMarkedAttendanceOnHolidays: true,
			considerUnmarkedAttendanceAs: 'Present',
			dailyWagesFractionForHalfDay: '0.5',
			rounding: 'bankers-legacy',
			reason: 'Reviewed against the pinned Frappe bench',
			recordedBy: 9,
		});
		expect(fake.sqlCalls.map(({ sql }) => sql)).toEqual([
			expect.stringContaining('GET_LOCK'),
			expect.stringContaining('FROM payroll_calculation_settings'),
			expect.stringContaining('FROM payroll_runs'),
			expect.stringContaining('FROM payroll_slips'),
			expect.stringContaining('INSERT INTO payroll_calculation_settings'),
			expect.stringContaining('RELEASE_LOCK'),
		]);
		expect(fake.sqlCalls[1]!.sql).toContain('FOR UPDATE');
		const insert = fake.sqlCalls[4]!;
		expect(insert.params).toEqual([
			1,
			'2027-01-01',
			null,
			'Leave',
			0,
			1,
			'Present',
			'0.5',
			'bankers-legacy',
		]);
		expect(fake.beginTransaction).toHaveBeenCalledTimes(1);
		expect(fake.commit).toHaveBeenCalledTimes(1);
		expect(fake.rollback).not.toHaveBeenCalled();
		// The named lock spans the commit: releasing before commit would let a
		// racing writer read the still-uncommitted empty table.
		expect(fake.commit.mock.invocationCallOrder[0]!).toBeLessThan(
			fake.query.mock.invocationCallOrder.at(-1)!
		);
		expect(payrollAuditRows(fake.rawExecute as unknown as Mock)).toEqual([
			expect.objectContaining({
				entityType: 'payroll_calculation_settings',
				entityId: 11,
				action: 'create',
				performedBy: 9,
				newValues: expect.objectContaining({
					effectiveFrom: '2027-01-01',
					effectiveTo: null,
					rounding: 'bankers-legacy',
					reason: 'Reviewed against the pinned Frappe bench',
				}),
			}),
		]);
	});

	it('refuses before acquiring the lock when the session actor is invalid', async () => {
		const fake = fakeConnection([]);

		await expect(
			recordPayrollCalculationSettings(fake.connection, validCommand, 0)
		).rejects.toMatchObject({
			name: 'PayrollCalculationSettingsError',
			status: 401,
		});
		expect(fake.sqlCalls).toEqual([]);
	});

	it('refuses a window that overlaps a bounded recorded window', async () => {
		const fake = fakeConnection([
			lockAcquired,
			[[storedSettingsRow()], []],
			lockReleased,
		]);

		await expect(
			recordPayrollCalculationSettings(
				fake.connection,
				{ ...validCommand, effectiveFrom: '2026-06-01' },
				9
			)
		).rejects.toMatchObject({
			status: 409,
			code: 'payroll_calculation_settings_overlap',
		});
		expect(fake.rollback).toHaveBeenCalledTimes(1);
		expect(fake.commit).not.toHaveBeenCalled();
		expect(fake.sqlCalls.some(({ sql }) => sql.includes('INSERT'))).toBe(false);
		expect(fake.rawExecute).not.toHaveBeenCalled();
	});

	it('succeeds an open-ended predecessor by closing it at the day before the new window', async () => {
		const fake = fakeConnection([
			lockAcquired,
			[
				[
					storedSettingsRow({ effective_to: null }),
					storedSettingsRow({
						id: 4,
						version: 1,
						effective_from: '2025-01-01',
						effective_to: '2025-12-31',
					}),
				],
				[],
			],
			[[], []],
			[[], []],
			[{ affectedRows: 1 }, []],
			[{ insertId: 12, affectedRows: 1 }, []],
			lockReleased,
		]);

		const recorded = await recordPayrollCalculationSettings(
			fake.connection,
			validCommand,
			9
		);

		expect(recorded).toMatchObject({ id: 12, version: 1 });
		const update = fake.sqlCalls.find(({ sql }) =>
			sql.includes('UPDATE payroll_calculation_settings')
		)!;
		expect(update.params).toEqual(['2026-12-31', 3, 3]);
		const audits = payrollAuditRows(fake.rawExecute as unknown as Mock);
		expect(audits).toHaveLength(2);
		expect(audits[0]).toMatchObject({
			entityType: 'payroll_calculation_settings',
			entityId: 3,
			action: 'update',
			performedBy: 9,
			oldValues: expect.objectContaining({ effectiveTo: null, version: 2 }),
			newValues: expect.objectContaining({
				effectiveTo: '2026-12-31',
				version: 3,
				reason: 'Reviewed against the pinned Frappe bench',
			}),
		});
		expect(audits[1]).toMatchObject({ entityId: 12, action: 'create' });
		// The predecessor covered everything from 2027 onward, so recorded-period
		// protection must scan to the end of time, not just the new window.
		const runsCall = fake.sqlCalls.find(({ sql }) =>
			sql.includes('FROM payroll_runs')
		)!;
		expect(runsCall.params).toEqual(['2027-01-01']);
	});

	it('refuses a successor when another row also overlaps the new window', async () => {
		const fake = fakeConnection([
			lockAcquired,
			[
				[
					storedSettingsRow({ effective_to: null }),
					storedSettingsRow({
						id: 5,
						effective_from: '2027-06-01',
						effective_to: '2027-06-30',
					}),
				],
				[],
			],
			lockReleased,
		]);

		await expect(
			recordPayrollCalculationSettings(fake.connection, validCommand, 9)
		).rejects.toMatchObject({
			status: 409,
			code: 'payroll_calculation_settings_overlap',
		});
		expect(
			fake.sqlCalls.some(({ sql }) =>
				sql.includes('UPDATE payroll_calculation_settings')
			)
		).toBe(false);
	});

	it('refuses a finalised or paid Payroll Run period in the window', async () => {
		const fake = fakeConnection([
			lockAcquired,
			[[], []],
			[[{ id: 5, month: 2, year: 2027, status: 'finalized' }], []],
			lockReleased,
		]);

		await expect(
			recordPayrollCalculationSettings(
				fake.connection,
				{ ...validCommand, effectiveTo: '2027-06-30' },
				9
			)
		).rejects.toMatchObject({
			status: 409,
			code: 'payroll_calculation_settings_locked_period',
			message: expect.stringContaining('2027-02-01'),
		});
		expect(fake.rollback).toHaveBeenCalledTimes(1);
		expect(fake.sqlCalls.some(({ sql }) => sql.includes('INSERT'))).toBe(false);
		expect(fake.rawExecute).not.toHaveBeenCalled();
		const runsCall = fake.sqlCalls.find(({ sql }) =>
			sql.includes('FROM payroll_runs')
		)!;
		expect(runsCall.params).toEqual(['2027-01-01', '2027-06-30']);
	});

	it('refuses a successor that would withdraw coverage from a later locked month', async () => {
		const fake = fakeConnection([
			lockAcquired,
			[[storedSettingsRow({ effective_to: null })], []],
			[[{ id: 6, month: 5, year: 2029, status: 'paid' }], []],
			lockReleased,
		]);

		await expect(
			recordPayrollCalculationSettings(fake.connection, validCommand, 9)
		).rejects.toMatchObject({
			status: 409,
			code: 'payroll_calculation_settings_locked_period',
			message: expect.stringContaining('2029-05-01'),
		});
		expect(
			fake.sqlCalls.some(({ sql }) =>
				sql.includes('UPDATE payroll_calculation_settings')
			)
		).toBe(false);
	});

	it('refuses a period with recorded Payroll Slips', async () => {
		const fake = fakeConnection([
			lockAcquired,
			[[], []],
			[[], []],
			[[{ id: 9, month: '2027-03-01' }], []],
			lockReleased,
		]);

		await expect(
			recordPayrollCalculationSettings(
				fake.connection,
				{ ...validCommand, effectiveTo: '2027-12-31' },
				9
			)
		).rejects.toMatchObject({
			status: 409,
			code: 'payroll_calculation_settings_recorded_period',
			message: expect.stringContaining('2027-03-01'),
		});
		expect(fake.rollback).toHaveBeenCalledTimes(1);
		expect(fake.sqlCalls.some(({ sql }) => sql.includes('INSERT'))).toBe(false);
	});

	it('fails closed when the write lock cannot be acquired', async () => {
		const fake = fakeConnection([[[{ acquired: 0 }], []]]);

		await expect(
			recordPayrollCalculationSettings(fake.connection, validCommand, 9)
		).rejects.toMatchObject({
			status: 409,
			code: 'payroll_calculation_settings_busy',
		});
		expect(fake.beginTransaction).not.toHaveBeenCalled();
		expect(fake.sqlCalls).toHaveLength(1);
	});

	it('refuses invalid input before acquiring the lock', async () => {
		const fake = fakeConnection([]);

		await expect(
			recordPayrollCalculationSettings(
				fake.connection,
				{ ...validCommand, reason: '' },
				9
			)
		).rejects.toBeInstanceOf(PayrollCalculationSettingsError);
		expect(fake.sqlCalls).toEqual([]);
	});
});

describe('listPayrollCalculationSettings', () => {
	it('returns an empty list for the empty table without querying audits', async () => {
		const fake = fakeConnection([[[], []]]);

		await expect(
			listPayrollCalculationSettings(fake.connection)
		).resolves.toEqual([]);
		expect(fake.sqlCalls).toHaveLength(1);
	});

	it('decodes stored rows and merges the audit reason and actor', async () => {
		const fake = fakeConnection([
			[
				[
					storedSettingsRow(),
					storedSettingsRow({
						id: 4,
						version: 1,
						effective_from: '2027-01-01',
						effective_to: null,
						rounding: 'commercial',
					}),
				],
				[],
			],
			[
				[
					{
						entity_id: 4,
						performed_by: 9,
						new_values: JSON.stringify({
							reason: 'Reviewed against the pinned Frappe bench',
						}),
					},
				],
				[],
			],
		]);

		const listed = await listPayrollCalculationSettings(fake.connection);

		expect(listed).toEqual([
			{
				id: 3,
				version: 2,
				effectiveFrom: '2026-01-01',
				effectiveTo: '2026-12-31',
				payrollBasedOn: 'Leave',
				includeHolidaysInTotalWorkingDays: false,
				considerMarkedAttendanceOnHolidays: true,
				considerUnmarkedAttendanceAs: 'Present',
				dailyWagesFractionForHalfDay: '0.5',
				rounding: 'bankers-legacy',
				reason: null,
				recordedBy: null,
			},
			expect.objectContaining({
				id: 4,
				effectiveFrom: '2027-01-01',
				effectiveTo: null,
				rounding: 'commercial',
				reason: 'Reviewed against the pinned Frappe bench',
				recordedBy: 9,
			}),
		]);
		const auditCall = fake.sqlCalls[1]!;
		expect(auditCall.sql).toContain('FROM payroll_audit_logs');
		expect(auditCall.params).toEqual([
			'payroll_calculation_settings',
			'create',
			3,
			4,
		]);
	});

	it('fails closed on an invalid stored row instead of listing a guess', async () => {
		const fake = fakeConnection([
			[[storedSettingsRow({ rounding: 'nearest' })], []],
		]);

		await expect(
			listPayrollCalculationSettings(fake.connection)
		).rejects.toMatchObject({
			status: 500,
			code: 'payroll_calculation_settings_invalid',
		});
		expect(fake.sqlCalls).toHaveLength(1);
	});

	it('fails closed on a stored row with impossible dates', async () => {
		const fake = fakeConnection([
			[[storedSettingsRow({ effective_from: '2026-02-30' })], []],
		]);

		await expect(
			listPayrollCalculationSettings(fake.connection)
		).rejects.toMatchObject({
			status: 500,
			code: 'payroll_calculation_settings_invalid',
		});
	});
});
