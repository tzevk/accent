import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ProjectRightsModule from '@/lib/project-rights';

const mockExecute = vi.fn();
const mockQuery = vi.fn();
const mockBeginTransaction = vi.fn();
const mockCommit = vi.fn();
const mockRollback = vi.fn();
const mockRelease = vi.fn();
const mockDbConnect = vi.fn();
const mockGetCurrentUser = vi.fn();
const mockGetTableColumns = vi.fn();
const { mockLoadLeadPolicy } = vi.hoisted(() => ({
	mockLoadLeadPolicy: vi.fn(),
}));

const mockDb = {
	execute: mockExecute,
	query: mockQuery,
	beginTransaction: mockBeginTransaction,
	commit: mockCommit,
	rollback: mockRollback,
	release: mockRelease,
};

vi.mock('@/utils/database', () => ({
	dbConnect: mockDbConnect,
}));

vi.mock('@/utils/api-permissions', () => ({
	getCurrentUser: mockGetCurrentUser,
}));

vi.mock('@/utils/schema-cache', () => ({
	getTableColumns: mockGetTableColumns,
}));

// Policy decisions stay real; only the stored-policy loader seam returns the
// default so the DB double can stay focused on receipt/close rows.
vi.mock('@/lib/project-rights', async (importOriginal) => {
	const actual = await importOriginal<typeof ProjectRightsModule>();
	return { ...actual, loadLeadPolicy: mockLoadLeadPolicy };
});

// Dynamic import is required here: vi.mock registrations above must be in
// place before the route module loads its database/auth dependencies.
const { GET, POST } =
	await import('@/app/api/projects/[id]/deputation-receipt/route');

const project = {
	id: 10,
	project_id: 'PRJ-10',
	project_code: 'CODE-10',
	name: 'Alpha Project',
	status: 'Ongoing',
	project_team: '[]',
};

const editor = {
	id: 42,
	email: 'editor@example.com',
	is_super_admin: 0,
	permissions: [],
	role_permissions: [],
	merged_permissions: ['projects:update'],
	field_permissions: { projectScopes: { projects: { update: 'all' } } },
};

const reader = {
	id: 43,
	email: 'reader@example.com',
	is_super_admin: 0,
	permissions: [],
	role_permissions: [],
	merged_permissions: ['projects:read'],
	field_permissions: { projectScopes: { projects: { read: 'all' } } },
};

const finance = {
	id: 46,
	email: 'finance@example.com',
	is_super_admin: 0,
	permissions: [],
	role_permissions: [],
	merged_permissions: ['projects:read', 'invoices:update'],
	field_permissions: { projectScopes: { projects: { read: 'all' } } },
};

const outsider = {
	id: 45,
	email: 'outsider@example.com',
	is_super_admin: 0,
	permissions: [],
	role_permissions: [],
	merged_permissions: [],
	field_permissions: {},
};

interface ReceiptRow {
	project_id: number;
	work_year: number;
	work_month: number;
	month: string;
	close_id: number;
	receipt_date: string;
	reference: string;
	recorded_by: number;
	recorded_at: Date;
}

interface Scenario {
	closeRow: Record<string, unknown> | null;
	snapshotLines: Record<string, unknown>[];
	receipt: ReceiptRow | null;
}

let scenario: Scenario;
let stringSqlOrder: string[];

function recordedReceipt(overrides: Partial<ReceiptRow> = {}): ReceiptRow {
	return {
		project_id: 10,
		work_year: 2026,
		work_month: 4,
		month: '2026-04-01',
		close_id: 50,
		receipt_date: '2026-05-12',
		reference: 'CHQ-123',
		recorded_by: 46,
		recorded_at: new Date('2026-05-12T10:00:00.000Z'),
		...overrides,
	};
}

function resetScenario() {
	scenario = {
		closeRow: {
			id: 50,
			project_id: 10,
			closed_by: 46,
			closed_at: new Date('2026-04-10T10:00:00.000Z'),
		},
		snapshotLines: [
			{
				deployment_id: 501,
				employee_id: 77,
				project_id: 10,
				report_id: 901,
				report_revision: 2,
				report_fingerprint: 'fingerprint-901',
				hours: '100.00',
				client_rate: '1000.00',
				client_amount: '100000.00',
				rate_effective_month: '2026-01-01',
				wage_rate: '300.00',
				employee_cost: '30000.00',
				margin: '70000.00',
				employee_code: 'EMP-77',
				first_name: 'Asha',
				last_name: 'Rao',
				email: 'asha@example.com',
			},
		],
		receipt: null,
	};
	stringSqlOrder = [];
}

function receiptInsertCount(): number {
	return stringSqlOrder.filter((sqlText) =>
		/insert into client_payment_receipts/i.test(sqlText)
	).length;
}

function installQueryDouble() {
	mockQuery.mockImplementation(
		async (sqlOrObject: unknown, params?: unknown) => {
			// Drizzle (mysql2 driver) calls client.query({ sql, rowsAsArray }, binds).
			if (sqlOrObject && typeof sqlOrObject === 'object') {
				return [{ insertId: 71, affectedRows: 1 }, []];
			}

			const sqlText = String(sqlOrObject);
			stringSqlOrder.push(sqlText);
			const binds = (params ?? []) as unknown[];

			if (sqlText.includes('FROM payroll_runs')) {
				return [[], []];
			}
			if (sqlText.includes('FROM projects WHERE')) {
				return [[{ id: 10 }], []];
			}
			if (sqlText.includes('client_payment_receipts')) {
				if (/insert into/i.test(sqlText)) {
					const [
						projectId,
						workYear,
						workMonth,
						month,
						closeId,
						receiptDate,
						reference,
						recordedBy,
					] = binds as [
						number,
						number,
						number,
						string,
						number,
						string,
						string,
						number,
					];
					scenario.receipt = recordedReceipt({
						project_id: projectId,
						work_year: workYear,
						work_month: workMonth,
						month,
						close_id: closeId,
						receipt_date: receiptDate,
						reference,
						recorded_by: recordedBy,
					});
					return [{ insertId: 71, affectedRows: 1 }, []];
				}
				const [projectId, workYear, workMonth] = binds as [
					number,
					number,
					number,
				];
				const hit =
					scenario.receipt &&
					scenario.receipt.project_id === projectId &&
					scenario.receipt.work_year === workYear &&
					scenario.receipt.work_month === workMonth
						? scenario.receipt
						: null;
				return [hit ? [{ ...hit }] : [], []];
			}
			if (sqlText.includes('FROM client_billing_close_lines')) {
				return [scenario.snapshotLines, []];
			}
			if (sqlText.includes('FROM client_billing_closes')) {
				return [scenario.closeRow ? [scenario.closeRow] : [], []];
			}
			return [[], []];
		}
	);
}

function getRequest(month: string | null): Request {
	const url =
		month === null
			? 'http://localhost/api/projects/PRJ-10/deputation-receipt'
			: `http://localhost/api/projects/PRJ-10/deputation-receipt?month=${month}`;
	return new Request(url, { method: 'GET' });
}

function request(body: unknown): Request {
	return new Request(
		'http://localhost/api/projects/PRJ-10/deputation-receipt',
		{
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		}
	);
}

function params(id = 'PRJ-10') {
	return { params: Promise.resolve({ id }) };
}

describe('/api/projects/[id]/deputation-receipt', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockExecute.mockReset();
		mockQuery.mockReset();
		resetScenario();
		installQueryDouble();

		mockDbConnect.mockResolvedValue(mockDb);
		mockGetCurrentUser.mockResolvedValue(reader);
		mockGetTableColumns.mockResolvedValue(
			new Set(['project_id', 'id', 'project_code', 'project_team'])
		);
		mockExecute.mockImplementation(async (sqlText: string) => {
			if (sqlText.includes('FROM projects p')) return [[project], []];
			return [[], []];
		});
		mockBeginTransaction.mockResolvedValue(undefined);
		mockCommit.mockResolvedValue(undefined);
		mockRollback.mockResolvedValue(undefined);
		mockRelease.mockResolvedValue(undefined);
		mockLoadLeadPolicy.mockResolvedValue({ sections: {} });
	});

	it('returns 401 without a session', async () => {
		mockGetCurrentUser.mockResolvedValueOnce(null);

		const response = await GET(getRequest('2026-04'), params());

		expect(response.status).toBe(401);
		expect(mockDbConnect).not.toHaveBeenCalled();
	});

	it('denies an outsider with the generic project body', async () => {
		mockGetCurrentUser.mockResolvedValue(outsider);

		const response = await GET(getRequest('2026-04'), params());
		const body = await response.json();

		expect(response.status).toBe(403);
		expect(body).toEqual({
			success: false,
			error: 'You do not have permission to access this project',
		});
	});

	it('rejects an invalid month with 400', async () => {
		const response = await GET(getRequest('2026-13'), params());

		expect(response.status).toBe(400);
		expect((await response.json()).code).toBe('invalid_month');
	});

	it('shows a reader the unrecorded receipt as nulls with no record permission', async () => {
		const response = await GET(getRequest('2026-04'), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data).toEqual({
			project_id: 10,
			month: '2026-04',
			receipt_date: null,
			reference: null,
			recorded_by: null,
			recorded_at: null,
			close_id: null,
			permissions: { record: false },
		});
	});

	it('shows Finance the recorded receipt, and another month never matches it', async () => {
		mockGetCurrentUser.mockResolvedValue(finance);
		scenario.receipt = recordedReceipt();

		const april = await (await GET(getRequest('2026-04'), params())).json();
		expect(april.data).toEqual({
			project_id: 10,
			month: '2026-04',
			receipt_date: '2026-05-12',
			reference: 'CHQ-123',
			recorded_by: 46,
			recorded_at: '2026-05-12T10:00:00.000Z',
			close_id: 50,
			permissions: { record: true },
		});

		const may = await (await GET(getRequest('2026-05'), params())).json();
		expect(may.data.month).toBe('2026-05');
		expect(may.data.receipt_date).toBeNull();
		expect(may.data.reference).toBeNull();
	});

	it('refuses recording from project section edit alone (Finance only)', async () => {
		mockGetCurrentUser.mockResolvedValue(editor);

		const response = await POST(
			request({
				month: '2026-04',
				receipt_date: '2026-05-12',
				reference: 'CHQ-123',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(403);
		expect(body).toEqual({
			success: false,
			error: 'You do not have permission to access this project',
		});
		expect(mockBeginTransaction).not.toHaveBeenCalled();
		expect(mockCommit).not.toHaveBeenCalled();
		expect(receiptInsertCount()).toBe(0);
	});

	it('records the full receipt for Finance against the closed statement', async () => {
		mockGetCurrentUser.mockResolvedValue(finance);

		const response = await POST(
			request({
				month: '2026-04',
				receipt_date: '2026-05-12',
				reference: '  CHQ-123  ',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data).toEqual({
			project_id: 10,
			month: '2026-04',
			receipt_date: '2026-05-12',
			reference: 'CHQ-123',
			recorded_by: 46,
			recorded_at: '2026-05-12T10:00:00.000Z',
			close_id: 50,
			permissions: { record: true },
		});
		expect(mockCommit).toHaveBeenCalledTimes(1);
		expect(receiptInsertCount()).toBe(1);
		expect(scenario.receipt?.recorded_by).toBe(46);
	});

	it('refuses a receipt for a month whose billing is not closed', async () => {
		mockGetCurrentUser.mockResolvedValue(finance);
		scenario.closeRow = null;

		const response = await POST(
			request({
				month: '2026-04',
				receipt_date: '2026-05-12',
				reference: 'CHQ-123',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('billing_not_closed');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(receiptInsertCount()).toBe(0);
	});

	it('returns the original record on an exact repeat without inserting again', async () => {
		mockGetCurrentUser.mockResolvedValue(finance);
		scenario.receipt = recordedReceipt({ recorded_by: 99 });

		const response = await POST(
			request({
				month: '2026-04',
				receipt_date: '2026-05-12',
				reference: 'CHQ-123',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.recorded_by).toBe(99);
		expect(body.data.recorded_at).toBe('2026-05-12T10:00:00.000Z');
		expect(mockCommit).toHaveBeenCalledTimes(1);
		expect(receiptInsertCount()).toBe(0);
	});

	it('conflicts a repeat with a different date or reference and writes nothing', async () => {
		mockGetCurrentUser.mockResolvedValue(finance);
		scenario.receipt = recordedReceipt();

		const response = await POST(
			request({
				month: '2026-04',
				receipt_date: '2026-05-13',
				reference: 'CHQ-999',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('receipt_conflict');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(receiptInsertCount()).toBe(0);
		expect(scenario.receipt.reference).toBe('CHQ-123');
	});

	it('forbids amount and partial-receipt fields instead of paying proportionally', async () => {
		mockGetCurrentUser.mockResolvedValue(finance);

		for (const extra of [{ amount: 50000 }, { partial: true }]) {
			const response = await POST(
				request({
					month: '2026-04',
					receipt_date: '2026-05-12',
					reference: 'CHQ-123',
					...extra,
				}),
				params()
			);

			expect(response.status).toBe(400);
			expect((await response.json()).code).toBe('unknown_field');
		}
		expect(mockBeginTransaction).not.toHaveBeenCalled();
		expect(mockCommit).not.toHaveBeenCalled();
		expect(receiptInsertCount()).toBe(0);
	});

	it('requires a full real receipt date and reference before any transaction', async () => {
		mockGetCurrentUser.mockResolvedValue(finance);

		const cases: Array<{ body: Record<string, unknown>; code: string }> = [
			{
				body: {
					month: '2026-04',
					receipt_date: '2026-05',
					reference: 'CHQ-123',
				},
				code: 'invalid_receipt_date',
			},
			{
				body: {
					month: '2026-04',
					receipt_date: '2026-02-30',
					reference: 'CHQ-123',
				},
				code: 'invalid_receipt_date',
			},
			{
				body: {
					month: '2026-04',
					receipt_date: '2026-05-12',
					reference: '   ',
				},
				code: 'invalid_reference',
			},
			{
				body: {
					month: '2026-04',
					receipt_date: '2026-05-12',
					reference: 'x'.repeat(256),
				},
				code: 'invalid_reference',
			},
			{
				body: {
					month: '2026-13',
					receipt_date: '2026-05-12',
					reference: 'CHQ-123',
				},
				code: 'invalid_month',
			},
		];

		for (const { body, code } of cases) {
			const response = await POST(request(body), params());
			expect(response.status).toBe(400);
			expect((await response.json()).code).toBe(code);
		}
		expect(mockBeginTransaction).not.toHaveBeenCalled();
		expect(mockCommit).not.toHaveBeenCalled();
		expect(receiptInsertCount()).toBe(0);
	});

	it('locks the project row by project_id when the row has no id', async () => {
		mockGetCurrentUser.mockResolvedValue(finance);
		const projectIdOnly = {
			project_id: 10,
			project_code: 'CODE-10',
			name: 'Alpha Project',
			status: 'Ongoing',
			project_team: '[]',
		};
		mockExecute.mockImplementation(async (sqlText: string) => {
			if (sqlText.includes('FROM projects p')) return [[projectIdOnly], []];
			return [[], []];
		});

		const response = await POST(
			request({
				month: '2026-04',
				receipt_date: '2026-05-12',
				reference: 'CHQ-123',
			}),
			params()
		);

		expect(response.status).toBe(200);
		expect(
			stringSqlOrder.some((sqlText) =>
				sqlText.includes(
					'SELECT project_id AS id FROM projects WHERE project_id = ?'
				)
			)
		).toBe(true);
	});
});
