import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockQuery = vi.fn();
const mockWithDb = vi.fn();

vi.mock('@/utils/database', () => ({
	withDb: (...args: unknown[]) => mockWithDb(...args),
}));

import { parseIstLocal } from '@/lib/work-periods';
import {
	fetchManhoursRecords,
	fetchProjectManhoursContributors,
	fetchProjectManhoursReport,
	financialMonthIndex,
	parseFinancialYear,
	resolveManhoursWorker,
} from './data-source';

// Drizzle's select mapper reads the driver rows positionally (it runs mysql2
// with rowsAsArray), so fixtures are arrays in the select order below. The
// fake connection still receives Drizzle's prepared-query object, whose SQL
// text keeps each read dispatchable.
mockWithDb.mockImplementation(async (work: (db: unknown) => unknown) =>
	work({
		query: (query: unknown, params: unknown[] = []) => {
			const text =
				typeof query === 'string'
					? query
					: String((query as { sql?: unknown } | null)?.sql ?? '');
			return mockQuery(text, params);
		},
	})
);

/** Build one positional driver row from named fixture values. */
function row(
	order: readonly string[],
	values: Record<string, unknown>
): unknown[] {
	return order.map((key) => values[key] ?? null);
}

const PERIOD_FIELDS = [
	'employee_id',
	'external_user_id',
	'start_ms',
	'end_ms',
	'project_id',
	'worker_employee_name',
	'worker_user_name',
	'worker_username',
	'worker_email',
] as const;

const LEGACY_FIELDS = [
	'project_id',
	'user_id',
	'employee_id',
	'daily_entries',
	'user_employee_id',
	'user_vendor_id',
	'worker_employee_name',
	'worker_user_name',
	'worker_username',
	'worker_email',
] as const;

const PROJECT_FIELDS = [
	'project_id',
	'project_name',
	'project_code',
	'client_name',
] as const;

function ist(value: string): number {
	const ms = parseIstLocal(value);
	if (ms === null) throw new Error(`Invalid IST fixture: ${value}`);
	return ms;
}

describe('financialMonthIndex', () => {
	it('maps IST dates onto the April–March year', () => {
		expect(financialMonthIndex('2026-04-01', 2026)).toBe(0);
		expect(financialMonthIndex('2026-12-31', 2026)).toBe(8);
		expect(financialMonthIndex('2027-01-01', 2026)).toBe(9);
		expect(financialMonthIndex('2027-03-31', 2026)).toBe(11);
	});

	it('rejects dates outside the selected year', () => {
		expect(financialMonthIndex('2026-03-31', 2026)).toBeNull();
		expect(financialMonthIndex('2027-04-01', 2026)).toBeNull();
		expect(financialMonthIndex('not-a-date', 2026)).toBeNull();
	});
});

describe('parseFinancialYear', () => {
	it('defaults to the latest financial year', () => {
		expect(parseFinancialYear(null, 2026)).toBe(2026);
	});

	it('accepts earlier and current years', () => {
		expect(parseFinancialYear('2026', 2026)).toBe(2026);
		expect(parseFinancialYear('2019', 2026)).toBe(2019);
	});

	it('rejects malformed, future and out-of-range years', () => {
		for (const value of ['', 'abc', '2026.5', '02026', '1999', '2027']) {
			expect(parseFinancialYear(value, 2026)).toBeNull();
		}
	});
});

describe('resolveManhoursWorker', () => {
	it('distinguishes people who share a display name by kind and id', () => {
		const employee = resolveManhoursWorker({
			employee_id: 7,
			user_id: 7,
			worker_employee_name: 'Asha',
		});
		const external = resolveManhoursWorker({
			user_id: 8,
			user_vendor_id: 3,
			worker_user_name: 'Asha',
		});

		expect(employee).toEqual({ kind: 'employee', id: 7, name: 'Asha' });
		expect(external).toEqual({ kind: 'external', id: 8, name: 'Asha' });
	});

	it('keeps a Work Period external owner even without a vendor link', () => {
		expect(
			resolveManhoursWorker({ external_user_id: 51, worker_user_name: 'Neha' })
		).toEqual({ kind: 'external', id: 51, name: 'Neha' });
	});

	it('marks rows with no worker evidence as unattributed', () => {
		expect(resolveManhoursWorker({ user_id: 9 })).toEqual({
			kind: 'unattributed',
			id: 0,
			name: 'Unattributed',
		});
	});
});

describe('fetchManhoursRecords', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('splits a Work Period that crosses 1 April at IST midnight', async () => {
		mockQuery.mockImplementation((sql: string) => {
			if (sql.includes('`work_periods`')) {
				return Promise.resolve([
					[
						row(PERIOD_FIELDS, {
							project_id: 10,
							employee_id: 7,
							start_ms: ist('2026-03-31T22:00'),
							end_ms: ist('2026-04-01T02:00'),
							worker_employee_name: 'Asha Employee',
						}),
					],
				]);
			}
			return Promise.resolve([[]]);
		});

		const records = await fetchManhoursRecords(2026);

		// The SQL prefilter is coarse by design; the IST split still returns
		// the 31 March slice, which the report drops as another year's.
		expect(records).toEqual([
			{
				projectId: 10,
				date: '2026-03-31',
				hours: 2,
				worker: { kind: 'employee', id: 7, name: 'Asha Employee' },
			},
			{
				projectId: 10,
				date: '2026-04-01',
				hours: 2,
				worker: { kind: 'employee', id: 7, name: 'Asha Employee' },
			},
		]);
	});

	it('counts canonical Work Periods and legacy entries once, split at IST midnight', async () => {
		mockQuery.mockImplementation((sql: string) => {
			if (sql.includes('`work_periods`')) {
				return Promise.resolve([
					[
						row(PERIOD_FIELDS, {
							project_id: 10,
							external_user_id: 51,
							start_ms: ist('2026-04-01T22:00'),
							end_ms: ist('2026-04-02T02:00'),
							worker_user_name: 'Neha Vendor',
						}),
					],
				]);
			}
			if (sql.includes('`user_activity_assignments`')) {
				return Promise.resolve([
					[
						row(LEGACY_FIELDS, {
							project_id: 10,
							user_id: 7,
							employee_id: 7,
							daily_entries: JSON.stringify([
								{ date: '2026-04-03', hours: 1.5 },
							]),
							// A projection copy on the base row must not be counted again.
							work_period_entries: JSON.stringify([
								{ date: '2026-04-01', hours: 2 },
								{ date: '2026-04-02', hours: 2 },
							]),
							worker_employee_name: 'Asha Employee',
						}),
						row(LEGACY_FIELDS, {
							project_id: 10,
							user_id: 8,
							employee_id: 8,
							daily_entries: 'not json',
						}),
					],
				]);
			}
			return Promise.resolve([[]]);
		});

		const records = await fetchManhoursRecords();

		expect(records).toEqual([
			{
				projectId: 10,
				date: '2026-04-01',
				hours: 2,
				worker: { kind: 'external', id: 51, name: 'Neha Vendor' },
			},
			{
				projectId: 10,
				date: '2026-04-02',
				hours: 2,
				worker: { kind: 'external', id: 51, name: 'Neha Vendor' },
			},
			{
				projectId: 10,
				date: '2026-04-03',
				hours: 1.5,
				worker: { kind: 'employee', id: 7, name: 'Asha Employee' },
			},
		]);
	});
});

describe('fetchProjectManhoursReport', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('keeps every non-deleted Project as a zero row when nothing was recorded', async () => {
		mockQuery.mockImplementation((sql: string) => {
			if (sql.includes('`projects`')) {
				return Promise.resolve([
					[
						row(PROJECT_FIELDS, {
							project_id: 1,
							project_name: 'Alpha',
							project_code: 'P-001',
							client_name: 'Acme',
						}),
					],
				]);
			}
			return Promise.resolve([[]]);
		});

		const report = await fetchProjectManhoursReport(2026);

		expect(report).toEqual({
			year: 2026,
			months: [
				'Apr 2026',
				'May 2026',
				'Jun 2026',
				'Jul 2026',
				'Aug 2026',
				'Sep 2026',
				'Oct 2026',
				'Nov 2026',
				'Dec 2026',
				'Jan 2027',
				'Feb 2027',
				'Mar 2027',
			],
			rows: [
				{
					id: 1,
					name: 'Alpha',
					number: 'P-001',
					client: 'Acme',
					hours: new Array(12).fill(0),
					total: 0,
				},
			],
		});
	});

	it('counts only the in-year slices of Work Periods that cross 1 April', async () => {
		mockQuery.mockImplementation((sql: string) => {
			if (sql.includes('`work_periods`')) {
				return Promise.resolve([
					[
						row(PERIOD_FIELDS, {
							project_id: 1,
							employee_id: 7,
							start_ms: ist('2026-03-31T22:00'),
							end_ms: ist('2026-04-01T02:00'),
							worker_employee_name: 'Asha',
						}),
						row(PERIOD_FIELDS, {
							project_id: 1,
							employee_id: 7,
							start_ms: ist('2027-03-31T22:00'),
							end_ms: ist('2027-04-01T02:00'),
							worker_employee_name: 'Asha',
						}),
					],
				]);
			}
			if (sql.includes('`user_activity_assignments`')) {
				return Promise.resolve([[]]);
			}
			return Promise.resolve([
				[
					row(PROJECT_FIELDS, {
						project_id: 1,
						project_name: 'Alpha',
						project_code: 'P-001',
						client_name: 'Acme',
					}),
				],
			]);
		});

		const report = await fetchProjectManhoursReport(2026);
		const project = report.rows[0];
		if (!project) throw new Error('Expected one Project row');

		// 1 April 2026 and 31 March 2027 are in the year; 31 March 2026 and
		// 1 April 2027 belong to its neighbours.
		expect(project.hours[0]).toBe(2);
		expect(project.hours[11]).toBe(2);
		expect(project.total).toBe(4);
	});

	it('drops legacy Daily Activity Entries recorded outside the selected year', async () => {
		mockQuery.mockImplementation((sql: string) => {
			if (sql.includes('`work_periods`')) {
				return Promise.resolve([[]]);
			}
			if (sql.includes('`user_activity_assignments`')) {
				return Promise.resolve([
					[
						row(LEGACY_FIELDS, {
							project_id: 1,
							user_id: 7,
							employee_id: 7,
							daily_entries: JSON.stringify([
								{ date: '2026-03-31', hours: 1 },
								{ date: '2026-04-01', hours: 2 },
								{ date: '2027-03-31', hours: 3 },
								{ date: '2027-04-01', hours: 4 },
							]),
							worker_employee_name: 'Asha',
						}),
					],
				]);
			}
			return Promise.resolve([
				[
					row(PROJECT_FIELDS, {
						project_id: 1,
						project_name: 'Alpha',
						project_code: 'P-001',
						client_name: 'Acme',
					}),
				],
			]);
		});

		const report = await fetchProjectManhoursReport(2026);
		const project = report.rows[0];
		if (!project) throw new Error('Expected one Project row');

		expect(project.hours[0]).toBe(2);
		expect(project.hours[11]).toBe(3);
		expect(project.total).toBe(5);
	});
});

describe('fetchProjectManhoursContributors', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	/** A live Project 10 unless `projectExists` is false. */
	function mockScopedDatabase({
		projectExists = true,
		periods = [],
		legacy = [],
	}: {
		projectExists?: boolean;
		periods?: Record<string, unknown>[];
		legacy?: Record<string, unknown>[];
	}) {
		mockQuery.mockImplementation((sql: string) => {
			if (sql.includes('`work_periods`')) {
				return Promise.resolve([
					periods.map((values) => row(PERIOD_FIELDS, values)),
				]);
			}
			if (sql.includes('`user_activity_assignments`')) {
				return Promise.resolve([
					legacy.map((values) => row(LEGACY_FIELDS, values)),
				]);
			}
			if (sql.includes('`projects`')) {
				return Promise.resolve([projectExists ? [[10]] : []]);
			}
			return Promise.resolve([[]]);
		});
	}

	it('groups one Project month by worker identity across activities', async () => {
		mockScopedDatabase({
			periods: [
				// 6.25 h for Employee 1.
				{
					project_id: 10,
					employee_id: 1,
					start_ms: ist('2026-05-04T09:00'),
					end_ms: ist('2026-05-04T15:15'),
					worker_employee_name: 'Asha',
				},
				// 2.25 h for External Team Member 51, who shares the name.
				{
					project_id: 10,
					external_user_id: 51,
					start_ms: ist('2026-05-18T10:00'),
					end_ms: ist('2026-05-18T12:15'),
					worker_user_name: 'Asha',
				},
				// A different Employee with the same display name.
				{
					project_id: 10,
					employee_id: 2,
					start_ms: ist('2026-05-20T09:00'),
					end_ms: ist('2026-05-20T10:00'),
					worker_employee_name: 'Asha',
				},
			],
			legacy: [
				// The same Employee's historical entry joins the same identity.
				{
					project_id: 10,
					user_id: 1,
					employee_id: 1,
					daily_entries: JSON.stringify([{ date: '2026-05-05', hours: 0.5 }]),
					worker_employee_name: 'Asha',
				},
			],
		});

		const data = await fetchProjectManhoursContributors(2026, 10, 1);

		expect(data).not.toBeNull();
		expect(data?.contributors).toEqual([
			{ kind: 'employee', id: 1, name: 'Asha', hours: 6.75 },
			{ kind: 'external', id: 51, name: 'Asha', hours: 2.25 },
			{ kind: 'employee', id: 2, name: 'Asha', hours: 1 },
		]);
		expect(data?.total).toBe(10);
	});

	it('sums fractions before display rounding', async () => {
		mockScopedDatabase({
			legacy: [
				{
					project_id: 10,
					user_id: 7,
					employee_id: 7,
					daily_entries: JSON.stringify([
						{ date: '2026-05-01', hours: 0.005 },
						{ date: '2026-05-02', hours: 0.005 },
					]),
					worker_employee_name: 'Asha',
				},
			],
		});

		const data = await fetchProjectManhoursContributors(2026, 10, 1);
		const contributor = data?.contributors[0];

		// Rounding each entry to two decimals first would give 0.02.
		expect(contributor?.hours).toBeCloseTo(0.01, 12);
		expect(data?.total).toBeCloseTo(0.01, 12);
	});

	it('keeps only slices inside the selected month', async () => {
		mockScopedDatabase({
			periods: [
				// 31 May 22:00 to 1 June 02:00: the SQL overlap keeps the row,
				// the IST split puts two hours in each month.
				{
					project_id: 10,
					employee_id: 1,
					start_ms: ist('2026-05-31T22:00'),
					end_ms: ist('2026-06-01T02:00'),
					worker_employee_name: 'Asha',
				},
			],
			legacy: [
				{
					project_id: 10,
					user_id: 1,
					employee_id: 1,
					daily_entries: JSON.stringify([
						{ date: '2026-05-10', hours: 1.5 },
						{ date: '2026-06-10', hours: 4 },
					]),
					worker_employee_name: 'Asha',
				},
			],
		});

		const may = await fetchProjectManhoursContributors(2026, 10, 1);
		const june = await fetchProjectManhoursContributors(2026, 10, 2);

		expect(may?.contributors).toEqual([
			{ kind: 'employee', id: 1, name: 'Asha', hours: 3.5 },
		]);
		expect(may?.total).toBe(3.5);
		expect(june?.contributors).toEqual([
			{ kind: 'employee', id: 1, name: 'Asha', hours: 6 },
		]);
		expect(june?.total).toBe(6);
	});

	it('keeps the 1 April slice in April and the 31 March slice in March', async () => {
		mockScopedDatabase({
			periods: [
				{
					project_id: 10,
					employee_id: 1,
					start_ms: ist('2026-03-31T22:00'),
					end_ms: ist('2026-04-01T02:00'),
					worker_employee_name: 'Asha',
				},
			],
		});

		const april = await fetchProjectManhoursContributors(2026, 10, 0);
		const march = await fetchProjectManhoursContributors(2025, 10, 11);

		expect(april?.contributors).toEqual([
			{ kind: 'employee', id: 1, name: 'Asha', hours: 2 },
		]);
		expect(april?.total).toBe(2);
		expect(march?.contributors).toEqual([
			{ kind: 'employee', id: 1, name: 'Asha', hours: 2 },
		]);
		expect(march?.total).toBe(2);
	});

	it('returns an empty breakdown for a live Project month with no records', async () => {
		mockScopedDatabase({});

		const data = await fetchProjectManhoursContributors(2026, 10, 1);

		expect(data).toEqual({ contributors: [], total: 0 });
	});

	it('returns null for a missing or deleted Project and reads no hours', async () => {
		mockScopedDatabase({ projectExists: false });

		const data = await fetchProjectManhoursContributors(2026, 10, 1);

		expect(data).toBeNull();
		const statements = mockQuery.mock.calls.map(([sql]) => String(sql));
		expect(statements.some((sql) => sql.includes('`work_periods`'))).toBe(
			false
		);
		expect(
			statements.some((sql) => sql.includes('`user_activity_assignments`'))
		).toBe(false);
	});
});
