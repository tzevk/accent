import { describe, expect, it, vi } from 'vitest';
import type { PoolConnection } from 'mysql2/promise';
import {
	LeaveConflict,
	allocateLeaveDates,
	applyApprovedLeave,
	calculateLeaveDays,
	computeDurationDays,
	deriveSandwichDatesInRange,
	ensureNoLeaveOverlap,
	estimateUnpaidLeaveDays,
	getActiveHolidaysInRange,
	lockLeaveEmployee,
	parseDateInput,
	parseLeaveAcknowledgment,
	reverseLeaveBalances,
	revertApprovedLeave,
	splitDaysByYear,
} from '@/utils/leave-helpers';

type SqlRow = Record<string, unknown>;
type QueryResult = {
	rows?: SqlRow[];
	header?: { affectedRows?: number };
};

function makeDb(handler: (sql: string, params: unknown[]) => QueryResult) {
	const calls: Array<{ sql: string; params: unknown[] }> = [];
	const query = vi.fn(
		async (queryArg: { sql: string }, params: unknown[] = []) => {
			const statement = String(queryArg?.sql ?? queryArg)
				.replace(/\s+/g, ' ')
				.trim();
			const values = params ?? [];
			calls.push({ sql: statement, params: values });
			const result = handler(statement, values) ?? { rows: [] };
			if (result.rows) return [result.rows, []];
			return [result.header ?? { affectedRows: 1 }, []];
		}
	);
	return {
		db: { query } as unknown as PoolConnection,
		calls,
		query,
	};
}

function callsMatching(
	calls: Array<{ sql: string; params: unknown[] }>,
	pattern: RegExp
) {
	return calls.filter((call) => pattern.test(call.sql));
}

function application(overrides: Record<string, unknown> = {}) {
	return {
		id: 7,
		user_id: 2,
		employee_id: 3,
		leave_type_id: 1,
		start_date: '2026-08-25',
		end_date: '2026-08-26',
		half_day: 0,
		is_paid: 1,
		code: 'CL',
		requires_balance: 0,
		default_annual_quota: 12,
		...overrides,
	};
}

function attendanceRow(overrides: Record<string, unknown> = {}) {
	return {
		id: 10,
		attendance_date: '2026-08-25',
		status: 'CL',
		approved_by: 1,
		approved_at: '2026-08-01 09:00:00',
		remarks: 'Leave #7',
		leave_application_id: 7,
		leave_days: 1,
		sandwich_original_status: null,
		sandwich_leave_type_id: null,
		sandwich_balance_days: null,
		...overrides,
	};
}

function applyDb(options: {
	holidays?: SqlRow[];
	attendance?: SqlRow[];
	balanceRows?: SqlRow[];
	overflowTypes?: SqlRow[];
	approvedMarkerRows?: SqlRow[];
}) {
	return makeDb((sql) => {
		if (/FROM holiday_master/.test(sql))
			return { rows: options.holidays ?? [] };
		if (
			/FROM leave_applications/.test(sql) &&
			/status = 'approved'/.test(sql)
		) {
			return { rows: options.approvedMarkerRows ?? [] };
		}
		if (/FROM employee_attendance/.test(sql)) {
			return { rows: options.attendance ?? [] };
		}
		if (/FROM employee_leaves/.test(sql)) {
			return { rows: options.balanceRows ?? [] };
		}
		if (/FROM leave_types/.test(sql)) {
			return { rows: options.overflowTypes ?? [] };
		}
		if (/^(INSERT|UPDATE|DELETE)/.test(sql)) {
			return { header: { affectedRows: 1 } };
		}
		return { rows: [] };
	});
}

function revertDb(options: { attendance?: SqlRow[]; balanceRows?: SqlRow[] }) {
	return makeDb((sql) => {
		if (/FROM employee_attendance/.test(sql) && sql.startsWith('SELECT')) {
			return { rows: options.attendance ?? [] };
		}
		if (/FROM employee_leaves/.test(sql) && sql.startsWith('SELECT')) {
			return { rows: options.balanceRows ?? [] };
		}
		if (/^(INSERT|UPDATE|DELETE)/.test(sql)) {
			return { header: { affectedRows: 1 } };
		}
		return { rows: [] };
	});
}

describe('pure working-date plan', () => {
	it('excludes Weekly Off days from the billed duration', () => {
		expect(computeDurationDays('2026-05-08', '2026-05-11')).toBe(2);
	});

	it('excludes active holiday dates supplied by the approval query', () => {
		expect(
			computeDurationDays(
				'2026-08-25',
				'2026-08-26',
				false,
				new Set(['2026-08-26'])
			)
		).toBe(1);
	});

	it('keeps a single-date half day at 0.5', () => {
		expect(computeDurationDays('2026-08-25', '2026-08-25', true)).toBe(0.5);
	});

	it('does not offer a half-day on a Weekly Off or mandatory Holiday', () => {
		expect(computeDurationDays('2031-12-07', '2031-12-07', true)).toBe(0);
		expect(
			computeDurationDays(
				'2031-12-02',
				'2031-12-02',
				true,
				new Set(['2031-12-02'])
			)
		).toBe(0);
	});

	it('returns duration plus the exact Sandwich dates', () => {
		expect(
			calculateLeaveDays('2026-05-08', '2026-05-11', false, new Set())
		).toEqual({
			duration_days: 2,
			sandwich_dates: ['2026-05-09', '2026-05-10'],
		});
	});

	it('derives a holiday wedge through the shared bracketing engine', () => {
		expect(
			deriveSandwichDatesInRange(
				'2026-08-25',
				'2026-08-27',
				false,
				new Set(['2026-08-26'])
			)
		).toEqual(['2026-08-26']);
		expect(deriveSandwichDatesInRange('2026-05-08', '2026-05-10')).toEqual([]);
	});

	it('apportions billable days across the 31 March year end only', () => {
		expect(splitDaysByYear('2027-03-30', '2027-04-02')).toEqual([
			{ year: 2026, days: 2 },
			{ year: 2027, days: 2 },
		]);
		expect(splitDaysByYear('2026-12-30', '2027-01-04')).toEqual([
			{ year: 2026, days: 5 },
		]);
	});

	it('validates real calendar dates', () => {
		expect(parseDateInput('2026-02-28')).toBe('2026-02-28');
		expect(parseDateInput('2026-02-31')).toBeNull();
		expect(parseDateInput('26-02-28')).toBeNull();
	});
});

describe('parseLeaveAcknowledgment', () => {
	it('treats an absent acknowledgement as an empty exact list', () => {
		expect(parseLeaveAcknowledgment({})).toEqual([]);
		expect(parseLeaveAcknowledgment(null)).toEqual([]);
	});

	it('accepts an exact date array and sorts it', () => {
		expect(
			parseLeaveAcknowledgment({
				sandwich_acknowledged_dates: ['2026-05-10', '2026-05-09'],
			})
		).toEqual(['2026-05-09', '2026-05-10']);
		expect(
			parseLeaveAcknowledgment({
				sandwich_acknowledged_dates: '["2026-05-09","2026-05-10"]',
			})
		).toEqual(['2026-05-09', '2026-05-10']);
	});

	it('rejects malformed, duplicated, or non-date entries', () => {
		expect(
			parseLeaveAcknowledgment({ sandwich_acknowledged_dates: 'nope' })
		).toBeNull();
		expect(
			parseLeaveAcknowledgment({
				sandwich_acknowledged_dates: ['2026-05-09', '2026-05-09'],
			})
		).toBeNull();
		expect(
			parseLeaveAcknowledgment({
				sandwich_acknowledged_dates: ['2026-02-31'],
			})
		).toBeNull();
		expect(
			parseLeaveAcknowledgment({ sandwich_acknowledged_dates: 2 })
		).toBeNull();
	});
});

describe('holiday and locking reads', () => {
	it('queries active non-optional holidays only', async () => {
		const { db, calls } = makeDb((sql) => {
			if (/FROM holiday_master/.test(sql)) {
				return { rows: [{ date: '2026-08-26' }] };
			}
			return { rows: [] };
		});
		const holidays = await getActiveHolidaysInRange(
			db,
			'2026-08-25',
			'2026-08-27'
		);
		expect([...holidays]).toEqual(['2026-08-26']);
		expect(calls[0].sql).toContain('is_active = 1');
		expect(calls[0].sql).toContain('COALESCE(is_optional, 0) = 0');
	});

	it('does not fake holidays when the database fails', async () => {
		const { db } = makeDb(() => {
			throw new Error('database down');
		});
		let failure: unknown;
		try {
			await getActiveHolidaysInRange(db, '2026-08-25', '2026-08-27');
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(Error);
		const error = failure as Error & { cause?: Error };
		expect(error.cause?.message ?? error.message).toBe('database down');
	});

	it('locks the canonical employees row and rejects a missing employee', async () => {
		const success = makeDb((sql) =>
			/FROM employees/.test(sql) ? { rows: [{ id: 3 }] } : { rows: [] }
		);
		await expect(lockLeaveEmployee(success.db, 3)).resolves.toBeUndefined();
		expect(success.calls[0].sql).toContain('FOR UPDATE');

		const missing = makeDb(() => ({ rows: [] }));
		await expect(lockLeaveEmployee(missing.db, 3)).rejects.toMatchObject({
			status: 409,
			code: 'leave_employee_missing',
		});
	});

	it('locks first, then rejects pending/approved overlaps with 409', async () => {
		const { db, calls } = makeDb((sql) => {
			if (/FROM employees/.test(sql)) return { rows: [{ id: 3 }] };
			if (/FROM leave_applications/.test(sql)) return { rows: [{ id: 9 }] };
			return { rows: [] };
		});
		await expect(
			ensureNoLeaveOverlap(db, 3, '2026-08-25', '2026-08-26', 7)
		).rejects.toMatchObject({
			status: 409,
			code: 'leave_overlap',
			data: { application_ids: [9] },
		});
		expect(calls[0].sql).toContain('FROM employees');
		expect(calls[1].sql).toContain("status IN ('pending', 'approved')");
		expect(calls[1].sql).toContain('FOR UPDATE');
	});
});

describe('allocateLeaveDates', () => {
	it('charges paid days to the yearly ledger and returns stable writes', async () => {
		const { db, calls } = makeDb((sql) => {
			if (/FROM employee_leaves/.test(sql)) return { rows: [] };
			if (/^(INSERT|UPDATE)/.test(sql)) {
				return { header: { affectedRows: 1, insertId: 1 } };
			}
			return { rows: [] };
		});
		const allocation = await allocateLeaveDates(
			db,
			3,
			{
				leave_type_id: 1,
				code: 'CL',
				is_paid: 1,
				requires_balance: 1,
				default_annual_quota: 12,
			},
			[
				{ date: '2026-08-26', days: 1 },
				{ date: '2026-08-25', days: 1 },
			]
		);
		expect(allocation.days).toEqual([
			{
				date: '2026-08-25',
				days: 1,
				status: 'CL',
				paid: true,
				balanceDays: 1,
			},
			{
				date: '2026-08-26',
				days: 1,
				status: 'CL',
				paid: true,
				balanceDays: 1,
			},
		]);
		expect(allocation.balances).toEqual([
			{ leave_type_id: 1, year: 2026, days: 2 },
		]);
		expect(callsMatching(calls, /^INSERT INTO employee_leaves/)).toHaveLength(
			1
		);
	});

	it('keeps a full day all-unpaid when only 0.5 remains', async () => {
		const { db } = makeDb((sql) => {
			if (/FROM employee_leaves/.test(sql)) {
				return { rows: [{ year: 2026, total_leaves: 12, used_leaves: 11.5 }] };
			}
			if (/FROM leave_types/.test(sql)) {
				return { rows: [{ id: 99, code: 'UL' }] };
			}
			return { header: { affectedRows: 1 } };
		});
		const allocation = await allocateLeaveDates(
			db,
			3,
			{
				leave_type_id: 1,
				code: 'CL',
				is_paid: 1,
				requires_balance: 1,
				default_annual_quota: 12,
			},
			[{ date: '2026-08-25', days: 1 }]
		);
		expect(allocation.days).toEqual([
			{
				date: '2026-08-25',
				days: 1,
				status: 'UL',
				paid: false,
				balanceDays: 0,
			},
		]);
		expect(allocation.balances).toEqual([]);
	});

	it('uses a paid half day when 0.5 remains and keeps an unpaid half day as HD', async () => {
		const paidDb = makeDb((sql) => {
			if (/FROM employee_leaves/.test(sql)) {
				return { rows: [{ year: 2026, total_leaves: 12, used_leaves: 11.5 }] };
			}
			return { header: { affectedRows: 1 } };
		});
		const paid = await allocateLeaveDates(
			paidDb.db,
			3,
			{
				leave_type_id: 1,
				code: 'CL',
				is_paid: 1,
				requires_balance: 1,
				default_annual_quota: 12,
			},
			[{ date: '2026-08-25', days: 0.5 }]
		);
		expect(paid.days[0]).toEqual({
			date: '2026-08-25',
			days: 0.5,
			status: 'CL',
			paid: true,
			balanceDays: 0.5,
		});
		expect(paid.balances).toEqual([
			{ leave_type_id: 1, year: 2026, days: 0.5 },
		]);

		const unpaidDb = makeDb((sql) => {
			if (/FROM employee_leaves/.test(sql)) {
				return { rows: [{ year: 2026, total_leaves: 0, used_leaves: 0 }] };
			}
			return { header: { affectedRows: 1 } };
		});
		const unpaid = await allocateLeaveDates(
			unpaidDb.db,
			3,
			{
				leave_type_id: 1,
				code: 'CL',
				is_paid: 1,
				requires_balance: 1,
				default_annual_quota: 12,
			},
			[{ date: '2026-08-25', days: 0.5 }]
		);
		expect(unpaid.days[0]).toEqual({
			date: '2026-08-25',
			days: 0.5,
			status: 'HD',
			paid: false,
			balanceDays: 0,
		});
	});

	it('writes an inherently unpaid type without drawing quota', async () => {
		const { db, calls } = makeDb(() => ({ rows: [] }));
		const allocation = await allocateLeaveDates(
			db,
			3,
			{
				leave_type_id: 5,
				code: 'LWP',
				is_paid: 0,
				requires_balance: 0,
				default_annual_quota: 0,
			},
			[{ date: '2026-08-25', days: 1 }]
		);
		expect(allocation.days[0]).toEqual({
			date: '2026-08-25',
			days: 1,
			status: 'LWP',
			paid: false,
			balanceDays: 0,
		});
		expect(allocation.balances).toEqual([]);
		expect(callsMatching(calls, /FROM employee_leaves/)).toHaveLength(0);
	});

	it('fails closed when an unpaid overflow type is missing', async () => {
		const { db } = makeDb((sql) => {
			if (/FROM employee_leaves/.test(sql)) {
				return { rows: [{ year: 2026, total_leaves: 0, used_leaves: 0 }] };
			}
			if (/FROM leave_types/.test(sql)) return { rows: [] };
			return { header: { affectedRows: 1 } };
		});
		await expect(
			allocateLeaveDates(
				db,
				3,
				{
					leave_type_id: 1,
					code: 'CL',
					is_paid: 1,
					requires_balance: 1,
					default_annual_quota: 12,
				},
				[{ date: '2026-08-25', days: 1 }]
			)
		).rejects.toMatchObject({
			status: 409,
			code: 'leave_overflow_type_missing',
		});
	});
});

describe('estimateUnpaidLeaveDays', () => {
	it('counts Sandwich days against the balance and writes nothing', async () => {
		const { db, calls } = makeDb((sql) => {
			if (/FROM employee_leaves/.test(sql)) {
				return { rows: [{ year: 2026, total_leaves: 2, used_leaves: 0 }] };
			}
			return { rows: [] };
		});
		const unpaid = await estimateUnpaidLeaveDays(
			db,
			3,
			{
				leave_type_id: 1,
				code: 'CL',
				is_paid: 1,
				requires_balance: 1,
				default_annual_quota: 12,
			},
			{
				startDate: '2026-08-28',
				endDate: '2026-08-31',
				halfDay: false,
			},
			new Set()
		);
		expect(unpaid).toBe(2);
		expect(callsMatching(calls, /^(INSERT|UPDATE|DELETE)/)).toHaveLength(0);
		expect(callsMatching(calls, /FOR UPDATE/)).toHaveLength(0);
	});

	it('uses each Leave Year balance across 31 March', async () => {
		const { db } = makeDb((sql) => {
			if (/FROM employee_leaves/.test(sql)) {
				return {
					rows: [
						{ year: 2025, total_leaves: 1, used_leaves: 0 },
						{ year: 2026, total_leaves: 1, used_leaves: 0 },
					],
				};
			}
			return { rows: [] };
		});
		const unpaid = await estimateUnpaidLeaveDays(
			db,
			3,
			{
				leave_type_id: 1,
				code: 'CL',
				is_paid: 1,
				requires_balance: 1,
				default_annual_quota: 12,
			},
			{
				startDate: '2026-03-30',
				endDate: '2026-04-01',
				halfDay: false,
			},
			new Set()
		);
		expect(unpaid).toBe(1);
	});

	it('records the joiner share as the Paid Leave ledger total', async () => {
		const { db, calls } = makeDb((sql) => {
			if (/FROM employee_leaves/.test(sql)) return { rows: [] };
			if (/FROM employees/.test(sql)) {
				return { rows: [{ joined_on: '2026-10-10' }] };
			}
			if (/^(INSERT|UPDATE)/.test(sql)) {
				return { header: { affectedRows: 1, insertId: 1 } };
			}
			return { rows: [] };
		});
		const allocation = await allocateLeaveDates(
			db,
			3,
			{
				leave_type_id: 1,
				code: 'PL',
				is_paid: 1,
				requires_balance: 1,
				default_annual_quota: 21,
			},
			[{ date: '2026-10-12', days: 1 }]
		);
		expect(allocation.balances).toEqual([
			{ leave_type_id: 1, year: 2026, days: 1 },
		]);
		const joining = callsMatching(calls, /FROM employees/)[0];
		expect(joining.sql).toContain('joined_on');
		expect(joining.sql).toContain('FROM employees');
		const insert = callsMatching(calls, /^INSERT INTO employee_leaves/)[0];
		expect(insert.params).toContain(10.5);
	});
});

describe('applyApprovedLeave', () => {
	it('writes working days with durable ownership and a version-4 audit', async () => {
		const { db, calls } = applyDb({});
		const audit = await applyApprovedLeave(db, application(), 1);
		expect(audit.version).toBe(4);
		expect(audit.attendance.map((entry) => entry.date)).toEqual([
			'2026-08-25',
			'2026-08-26',
		]);
		expect(audit.applied_paid_days).toBe(2);
		expect(audit.applied_unpaid_days).toBe(0);
		expect(audit.affected_dates).toEqual(['2026-08-25', '2026-08-26']);
		// The route owns the mutex and overlap check; the helper must not
		// repeat either read.
		expect(callsMatching(calls, /FROM employees/)).toHaveLength(0);
		expect(callsMatching(calls, /FROM leave_applications/)).toHaveLength(0);

		const inserts = callsMatching(calls, /^INSERT INTO employee_attendance/);
		expect(inserts).toHaveLength(2);
		expect(inserts[0].params[1]).toBe('2026-08-25');
		expect(inserts[0].params[2]).toBe('CL');
		expect(inserts[0].params[5]).toBe(7);
		expect(inserts[0].params[6]).toBe(1);
	});

	it('uses the caller holiday snapshot without repeating the query', async () => {
		const { db, calls } = applyDb({});
		await applyApprovedLeave(db, application(), 1, new Set(['2026-08-26']));
		expect(callsMatching(calls, /FROM holiday_master/)).toHaveLength(0);
		expect(
			callsMatching(calls, /^INSERT INTO employee_attendance/)
		).toHaveLength(1);
	});

	it('returns the current plan in an acknowledgement mismatch conflict', async () => {
		const { db, calls } = applyDb({});
		await expect(
			applyApprovedLeave(
				db,
				application({
					start_date: '2026-05-08',
					end_date: '2026-05-11',
					sandwich_acknowledged_dates: [],
				}),
				1
			)
		).rejects.toMatchObject({
			status: 409,
			code: 'leave_sandwich_acknowledgment_mismatch',
			data: {
				id: 7,
				employee_id: 3,
				duration_days: 2,
				sandwich_dates: ['2026-05-09', '2026-05-10'],
				sandwich_days_count: 2,
			},
		});
		expect(callsMatching(calls, /^(INSERT|UPDATE|DELETE)/)).toHaveLength(0);
	});

	it('excludes active holidays from attendance writes', async () => {
		const { db, calls } = applyDb({
			holidays: [{ date: '2026-08-26' }],
		});
		const audit = await applyApprovedLeave(db, application(), 1);
		expect(audit.attendance.map((entry) => entry.date)).toEqual(['2026-08-25']);
		expect(audit.applied_paid_days).toBe(1);
		expect(
			callsMatching(calls, /^INSERT INTO employee_attendance/)
		).toHaveLength(1);
	});

	it('writes exact Sandwich dates and charges four days', async () => {
		const { db, calls } = applyDb({});
		const audit = await applyApprovedLeave(
			db,
			application({
				start_date: '2026-05-08',
				end_date: '2026-05-11',
				requires_balance: 1,
			}),
			1
		);
		expect(audit.attendance.map((entry) => entry.date)).toEqual([
			'2026-05-08',
			'2026-05-09',
			'2026-05-10',
			'2026-05-11',
		]);
		expect(audit.sandwich.dates).toEqual(['2026-05-09', '2026-05-10']);
		expect(audit.balances).toEqual([{ leave_type_id: 1, year: 2026, days: 4 }]);
		expect(audit.applied_paid_days).toBe(4);
		expect(audit.applied_unpaid_days).toBe(0);
		const sandwichInsert = callsMatching(
			calls,
			/^INSERT INTO employee_attendance/
		).find((call) => call.params[1] === '2026-05-09');
		expect(sandwichInsert?.params[7]).toBeNull();
		expect(sandwichInsert?.params[8]).toBeNull();
		expect(sandwichInsert?.params[9]).toBeNull();
	});

	it('charges paid half days as the leave code with leave_days 0.5', async () => {
		const { db, calls } = applyDb({
			balanceRows: [{ year: 2026, total_leaves: 12, used_leaves: 11.5 }],
		});
		const audit = await applyApprovedLeave(
			db,
			application({
				start_date: '2026-08-25',
				end_date: '2026-08-25',
				half_day: 1,
				requires_balance: 1,
			}),
			1
		);
		expect(audit.balances).toEqual([
			{ leave_type_id: 1, year: 2026, days: 0.5 },
		]);
		expect(audit.applied_paid_days).toBe(0.5);
		expect(audit.applied_unpaid_days).toBe(0);
		const insert = callsMatching(calls, /^INSERT INTO employee_attendance/)[0];
		expect(insert.params[2]).toBe('CL');
		expect(insert.params[6]).toBe(0.5);
	});

	it('makes a full day all-unpaid when only 0.5 balance remains', async () => {
		const { db, calls } = applyDb({
			balanceRows: [{ year: 2026, total_leaves: 12, used_leaves: 11.5 }],
			overflowTypes: [{ id: 99, code: 'UL' }],
		});
		const audit = await applyApprovedLeave(
			db,
			application({
				start_date: '2026-08-25',
				end_date: '2026-08-25',
				requires_balance: 1,
			}),
			1
		);
		expect(audit.balances).toEqual([]);
		expect(audit.applied_paid_days).toBe(0);
		expect(audit.applied_unpaid_days).toBe(1);
		expect(audit.sandwich.overflowCode).toBe('UL');
		const insert = callsMatching(calls, /^INSERT INTO employee_attendance/)[0];
		expect(insert.params[2]).toBe('UL');
		expect(insert.params[6]).toBe(1);
		expect(callsMatching(calls, /^INSERT INTO employee_leaves/)).toHaveLength(
			0
		);
	});

	it('keeps an unpaid half day as HD with leave_days 0.5', async () => {
		const { db, calls } = applyDb({
			balanceRows: [{ year: 2026, total_leaves: 0, used_leaves: 0 }],
		});
		const audit = await applyApprovedLeave(
			db,
			application({
				start_date: '2026-08-25',
				end_date: '2026-08-25',
				half_day: 1,
				requires_balance: 1,
			}),
			1
		);
		expect(audit.balances).toEqual([]);
		expect(audit.applied_paid_days).toBe(0);
		expect(audit.applied_unpaid_days).toBe(0.5);
		const insert = callsMatching(calls, /^INSERT INTO employee_attendance/)[0];
		expect(insert.params[2]).toBe('HD');
		expect(insert.params[6]).toBe(0.5);
	});

	it('captures the exact previous fields before converting a Sandwich row', async () => {
		const { db } = applyDb({
			attendance: [
				attendanceRow({
					id: 11,
					attendance_date: '2026-05-09',
					status: 'WO',
					approved_by: 5,
					approved_at: '2026-05-01 10:00:00',
					remarks: 'original off remark',
					leave_application_id: null,
					leave_days: null,
					sandwich_original_status: null,
					sandwich_leave_type_id: null,
					sandwich_balance_days: null,
				}),
			],
		});
		const audit = await applyApprovedLeave(
			db,
			application({
				start_date: '2026-05-08',
				end_date: '2026-05-11',
				requires_balance: 1,
			}),
			1
		);
		const entry = audit.attendance.find((item) => item.date === '2026-05-09');
		expect(entry?.prev_status).toBe('WO');
		expect(entry?.previous).toEqual({
			status: 'WO',
			approved_by: 5,
			approved_at: '2026-05-01 10:00:00',
			remarks: 'original off remark',
			leave_application_id: null,
			leave_days: null,
			sandwich_original_status: null,
			sandwich_leave_type_id: null,
			sandwich_balance_days: null,
		});
	});

	it('refuses protected attendance for the entire plan', async () => {
		const { db, calls } = applyDb({
			attendance: [
				attendanceRow({
					attendance_date: '2026-08-25',
					status: 'P',
					leave_application_id: null,
					remarks: null,
				}),
			],
		});
		await expect(
			applyApprovedLeave(db, application(), 1)
		).rejects.toMatchObject({
			status: 409,
			code: 'leave_attendance_conflict',
		});
		expect(callsMatching(calls, /^(INSERT|UPDATE|DELETE)/)).toHaveLength(0);
	});

	it('refuses an attendance row owned by another leave application', async () => {
		const { db } = applyDb({
			attendance: [
				attendanceRow({
					attendance_date: '2026-08-25',
					leave_application_id: 9,
				}),
			],
		});
		await expect(
			applyApprovedLeave(db, application(), 1)
		).rejects.toMatchObject({
			status: 409,
			code: 'leave_attendance_owned',
		});
	});

	it('refuses manual Sandwich provenance it cannot safely overwrite', async () => {
		const { db } = applyDb({
			attendance: [
				attendanceRow({
					attendance_date: '2026-05-09',
					status: 'WO',
					leave_application_id: null,
					remarks: null,
					sandwich_original_status: 'WO',
					sandwich_leave_type_id: 2,
					sandwich_balance_days: 1,
				}),
			],
		});
		await expect(
			applyApprovedLeave(
				db,
				application({
					start_date: '2026-05-08',
					end_date: '2026-05-11',
				}),
				1
			)
		).rejects.toMatchObject({
			status: 409,
			code: 'leave_attendance_conflict',
		});
	});

	it('allows replacing a stale marker left by a rejected application', async () => {
		const { db } = applyDb({
			attendance: [
				attendanceRow({
					id: 12,
					attendance_date: '2026-05-09',
					status: 'WO',
					leave_application_id: null,
					remarks: 'Leave #9',
					leave_days: null,
					sandwich_original_status: null,
					sandwich_leave_type_id: null,
					sandwich_balance_days: null,
				}),
			],
			approvedMarkerRows: [],
		});
		const audit = await applyApprovedLeave(
			db,
			application({
				start_date: '2026-05-08',
				end_date: '2026-05-11',
			}),
			1
		);
		expect(audit.attendance.map((entry) => entry.date)).toEqual([
			'2026-05-08',
			'2026-05-09',
			'2026-05-10',
			'2026-05-11',
		]);
	});

	it('refuses a legacy marker matching an approved application', async () => {
		const { db, calls } = applyDb({
			attendance: [
				attendanceRow({
					id: 12,
					attendance_date: '2026-05-09',
					status: 'WO',
					leave_application_id: null,
					remarks: 'Leave #9',
					leave_days: null,
					sandwich_original_status: null,
					sandwich_leave_type_id: null,
					sandwich_balance_days: null,
				}),
			],
			approvedMarkerRows: [{ id: 9 }],
		});
		await expect(
			applyApprovedLeave(
				db,
				application({
					start_date: '2026-05-08',
					end_date: '2026-05-11',
				}),
				1
			)
		).rejects.toMatchObject({
			status: 409,
			code: 'leave_attendance_legacy_conflict',
			data: { approved_application_ids: [9] },
		});
		expect(callsMatching(calls, /^(INSERT|UPDATE|DELETE)/)).toHaveLength(0);
	});
});

describe('revertApprovedLeave', () => {
	it('restores exact prior fields and deletes rows it created', async () => {
		const audit = {
			version: 3,
			attendance: [
				{ date: '2026-05-08', prev_status: null, previous: null },
				{
					date: '2026-05-09',
					prev_status: 'WO',
					previous: {
						status: 'WO',
						approved_by: null,
						approved_at: null,
						remarks: 'original off remark',
						leave_application_id: null,
						leave_days: null,
						sandwich_original_status: null,
						sandwich_leave_type_id: null,
						sandwich_balance_days: null,
					},
				},
			],
			balances: [{ leave_type_id: 1, year: 2026, days: 1 }],
			sandwich: {
				dates: ['2026-05-09'],
				overflowDates: [],
				overflowLeaveTypeId: null,
				overflowCode: null,
			},
			applied_paid_days: 1,
			applied_unpaid_days: 1,
			affected_dates: ['2026-05-08', '2026-05-09'],
		};
		const { db, calls } = revertDb({
			attendance: [
				attendanceRow({
					id: 20,
					attendance_date: '2026-05-08',
					leave_application_id: 7,
				}),
				attendanceRow({
					id: 21,
					attendance_date: '2026-05-09',
					leave_application_id: 7,
				}),
			],
			balanceRows: [{ year: 2026, total_leaves: 12, used_leaves: 1 }],
		});
		const dates = await revertApprovedLeave(db, {
			id: 7,
			employee_id: 3,
			written_attendance: JSON.stringify(audit),
		});
		expect(dates).toEqual(['2026-05-08', '2026-05-09']);

		const deletes = callsMatching(calls, /^DELETE FROM employee_attendance/);
		expect(deletes).toHaveLength(1);
		const restores = callsMatching(calls, /^UPDATE employee_attendance/);
		expect(restores).toHaveLength(1);
		expect(restores[0].params[0]).toBe('WO');
		expect(restores[0].params[3]).toBe('original off remark');
		const balanceUpdates = callsMatching(calls, /^UPDATE employee_leaves/);
		expect(balanceUpdates).toHaveLength(1);
		expect(balanceUpdates[0].params[0]).toBe(1);
	});

	it.each([
		// Calendar-year audits: March moved to the 2025 Leave Year.
		[3, [{ leave_type_id: 1, year: 2026, days: 2 }], [2025, 2026]],
		// Leave Year audits are already exact.
		[
			4,
			[
				{ leave_type_id: 1, year: 2025, days: 1 },
				{ leave_type_id: 1, year: 2026, days: 1 },
			],
			[2025, 2026],
		],
	])(
		'credits both Leave Years when reversing a version-%i audit across 31 March',
		async (version, balances, expectedYears) => {
			const dates = ['2026-03-31', '2026-04-01'];
			const { db, calls } = revertDb({
				attendance: dates.map((date, index) =>
					attendanceRow({
						id: 40 + index,
						attendance_date: date,
						status: 'PL',
						leave_days: '1.0',
						leave_application_id: 7,
					})
				),
				balanceRows: [{ total_leaves: 21, used_leaves: 1 }],
			});
			await revertApprovedLeave(db, {
				id: 7,
				employee_id: 3,
				written_attendance: JSON.stringify({
					version,
					attendance: dates.map((date) => ({
						date,
						prev_status: null,
						previous: null,
					})),
					balances,
				}),
			});
			const updates = callsMatching(calls, /^UPDATE employee_leaves/);
			expect(updates.map((call) => call.params[3])).toEqual(expectedYears);
			expect(updates.map((call) => call.params[0])).toEqual([1, 1]);
		}
	);

	it('refuses an underfilled ledger instead of flooring', async () => {
		const { db } = revertDb({
			attendance: [
				attendanceRow({
					id: 20,
					attendance_date: '2026-05-08',
					leave_application_id: 7,
				}),
			],
			balanceRows: [{ year: 2026, total_leaves: 12, used_leaves: 0.5 }],
		});
		await expect(
			revertApprovedLeave(db, {
				id: 7,
				employee_id: 3,
				written_attendance: JSON.stringify({
					version: 3,
					attendance: [
						{ date: '2026-05-08', prev_status: null, previous: null },
					],
					balances: [{ leave_type_id: 1, year: 2026, days: 1 }],
					sandwich: {
						dates: [],
						overflowDates: [],
						overflowLeaveTypeId: null,
						overflowCode: null,
					},
					applied_paid_days: 1,
					applied_unpaid_days: 0,
					affected_dates: ['2026-05-08'],
				}),
			})
		).rejects.toMatchObject({
			status: 409,
			code: 'leave_balance_reversal_underfilled',
		});
	});

	it('fails closed when the audit is missing', async () => {
		const { db } = revertDb({});
		await expect(
			revertApprovedLeave(db, {
				id: 7,
				employee_id: 3,
				written_attendance: null,
			})
		).rejects.toMatchObject({
			status: 409,
			code: 'leave_audit_missing',
		});
	});

	it('refuses legacy overwritten rows whose prior fields were never audited', async () => {
		const { db, calls } = revertDb({
			attendance: [
				attendanceRow({
					attendance_date: '2026-05-09',
					status: 'CL',
					leave_application_id: null,
					remarks: 'Leave #7',
				}),
			],
		});
		await expect(
			revertApprovedLeave(db, {
				id: 7,
				employee_id: 3,
				written_attendance: JSON.stringify({
					version: 2,
					attendance: [{ date: '2026-05-09', prev_status: 'WO' }],
					balances: [],
				}),
			})
		).rejects.toMatchObject({
			status: 409,
			code: 'leave_legacy_audit_unsafe',
		});
		expect(callsMatching(calls, /^(INSERT|UPDATE|DELETE)/)).toHaveLength(0);
	});

	it('safely reverses a legacy row it provably created', async () => {
		const { db, calls } = revertDb({
			attendance: [
				attendanceRow({
					id: 33,
					attendance_date: '2026-05-08',
					status: 'CL',
					leave_application_id: null,
					remarks: 'Leave #7',
				}),
			],
			balanceRows: [{ year: 2026, total_leaves: 12, used_leaves: 1 }],
		});
		const dates = await revertApprovedLeave(db, {
			id: 7,
			employee_id: 3,
			written_attendance: JSON.stringify({
				version: 1,
				attendance: [{ date: '2026-05-08', prev_status: null }],
				balances: [{ leave_type_id: 1, year: 2026, days: 1 }],
			}),
		});
		expect(dates).toEqual(['2026-05-08']);
		expect(
			callsMatching(calls, /^DELETE FROM employee_attendance/)
		).toHaveLength(1);
		expect(callsMatching(calls, /^UPDATE employee_leaves/)).toHaveLength(1);
	});

	it('refuses to reverse a row whose current status is protected', async () => {
		const { db, calls } = revertDb({
			attendance: [
				attendanceRow({
					id: 20,
					attendance_date: '2026-05-08',
					status: 'P',
					leave_application_id: 7,
				}),
			],
		});
		await expect(
			revertApprovedLeave(db, {
				id: 7,
				employee_id: 3,
				written_attendance: JSON.stringify({
					version: 3,
					attendance: [
						{ date: '2026-05-08', prev_status: null, previous: null },
					],
					balances: [],
					sandwich: {
						dates: [],
						overflowDates: [],
						overflowLeaveTypeId: null,
						overflowCode: null,
					},
					applied_paid_days: 1,
					applied_unpaid_days: 0,
					affected_dates: ['2026-05-08'],
				}),
			})
		).rejects.toMatchObject({
			status: 409,
			code: 'leave_attendance_reversal_protected',
		});
		expect(callsMatching(calls, /^(INSERT|UPDATE|DELETE)/)).toHaveLength(0);
	});
});

describe('reverseLeaveBalances', () => {
	it('refuses a missing ledger row', async () => {
		const { db } = makeDb((sql) =>
			/FROM employee_leaves/.test(sql) ? { rows: [] } : { rows: [] }
		);
		await expect(
			reverseLeaveBalances(db, 3, [{ leave_type_id: 1, year: 2026, days: 1 }])
		).rejects.toMatchObject({
			status: 409,
			code: 'leave_balance_reversal_missing',
		});
	});

	it('decrements the exact recorded amount', async () => {
		const { db, calls } = makeDb((sql) => {
			if (/FROM employee_leaves/.test(sql)) {
				return { rows: [{ used_leaves: 2 }] };
			}
			if (/^UPDATE employee_leaves/.test(sql)) {
				return { header: { affectedRows: 1 } };
			}
			return { rows: [] };
		});
		await reverseLeaveBalances(db, 3, [
			{ leave_type_id: 1, year: 2026, days: 1.5 },
		]);
		const updates = callsMatching(calls, /^UPDATE employee_leaves/);
		expect(updates).toHaveLength(1);
		expect(updates[0].params[0]).toBe(1.5);
	});

	it('is a LeaveConflict with stable status, code, and data', () => {
		const conflict = new LeaveConflict(409, 'leave_overlap', 'overlap', {
			application_ids: [1],
		});
		expect(conflict.status).toBe(409);
		expect(conflict.code).toBe('leave_overlap');
		expect(conflict.data).toEqual({ application_ids: [1] });
	});
});
