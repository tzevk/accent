import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ProjectRightsModule from '@/lib/project-rights';
import type * as SalaryDirectoryModule from '@/lib/salary-profile-directory';

const mockExecute = vi.fn();
const mockQuery = vi.fn();
const mockBeginTransaction = vi.fn();
const mockCommit = vi.fn();
const mockRollback = vi.fn();
const mockRelease = vi.fn();
const mockDbConnect = vi.fn();
const mockGetCurrentUser = vi.fn();
const mockGetTableColumns = vi.fn();
const { mockLoadLeadPolicy, mockLoadSalaryProfileBatch } = vi.hoisted(() => ({
	mockLoadLeadPolicy: vi.fn(),
	mockLoadSalaryProfileBatch: vi.fn(),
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
// default so the DB double can stay focused on billing rows.
vi.mock('@/lib/project-rights', async (importOriginal) => {
	const actual = await importOriginal<typeof ProjectRightsModule>();
	return { ...actual, loadLeadPolicy: mockLoadLeadPolicy };
});

// The dated Salary Profile batch seam returns scenario wages; the real
// resolution is payroll's, billing only consumes pay_terms.hourly_wage.
vi.mock('@/lib/salary-profile-directory', async (importOriginal) => {
	const actual = await importOriginal<typeof SalaryDirectoryModule>();
	return { ...actual, loadSalaryProfileBatch: mockLoadSalaryProfileBatch };
});

// Dynamic import is required here: vi.mock registrations above must be in
// place before the route module loads its database/auth dependencies.
const { GET, POST } =
	await import('@/app/api/projects/[id]/deputation-billing/route');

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

const payrollReader = {
	id: 47,
	email: 'payroll@example.com',
	is_super_admin: 0,
	permissions: [],
	role_permissions: [],
	merged_permissions: ['projects:read', 'payroll:read'],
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

function deploymentListRow(overrides: Record<string, unknown> = {}) {
	return {
		id: 501,
		employee_id: 77,
		project_id: 10,
		start_month: '2026-01-01',
		end_month: '2026-12-01',
		created_by: 99,
		employee_code: 'EMP-77',
		first_name: 'Asha',
		last_name: 'Rao',
		email: 'asha@example.com',
		...overrides,
	};
}

function deploymentRow(overrides: Record<string, unknown> = {}) {
	return {
		id: 501,
		employee_id: 77,
		project_id: 10,
		start_month: '2026-01-01',
		end_month: '2026-12-01',
		created_by: 99,
		...overrides,
	};
}

function reportRow(overrides: Record<string, unknown> = {}) {
	return {
		id: 901,
		deployment_id: 501,
		employee_id: 77,
		project_id: 10,
		work_year: 2026,
		work_month: 4,
		month: '2026-04-01',
		hours: '100.00',
		revision: 2,
		entered_by: 42,
		entered_at: new Date('2026-04-05T10:00:00.000Z'),
		confirmed_by: 44,
		confirmed_at: new Date('2026-04-06T10:00:00.000Z'),
		updated_at: new Date('2026-04-06T10:00:00.000Z'),
		...overrides,
	};
}

function snapshotLineRow(overrides: Record<string, unknown> = {}) {
	return {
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
		...overrides,
	};
}

interface Scenario {
	employeeExists: boolean;
	deploymentById: Record<string, unknown> | null;
	listDeployments: Record<string, unknown>[];
	projectDeployments: Record<string, unknown>[];
	cleanReports: Record<string, unknown>[];
	rates: Array<{
		deployment_id: number;
		effective_month: string;
		rate: string;
	}>;
	existingRateRow: boolean;
	coveringEmployeeIds: number[];
	/** Employee a simulated concurrent creation adds after discovery would run. */
	lateCoveringEmployeeId: number | null;
	lateCoveringApplied: boolean;
	closeRow: Record<string, unknown> | null;
	closes: Array<{ month: string; deployment_ids: number[] }>;
	snapshotLines: Record<string, unknown>[];
	wages: Record<number, number | null>;
}

let scenario: Scenario;
let drizzleWrites: { sql: string; binds: unknown[] }[];
let stringSqlOrder: string[];
let employeeLockIds: number[];

function resetScenario() {
	scenario = {
		employeeExists: true,
		deploymentById: deploymentRow(),
		listDeployments: [deploymentListRow()],
		projectDeployments: [deploymentRow()],
		cleanReports: [reportRow()],
		rates: [
			{ deployment_id: 501, effective_month: '2026-01-01', rate: '1000.00' },
		],
		existingRateRow: false,
		coveringEmployeeIds: [77],
		lateCoveringEmployeeId: null,
		lateCoveringApplied: false,
		closeRow: null,
		closes: [],
		snapshotLines: [],
		wages: { 77: 300 },
	};
	drizzleWrites = [];
	stringSqlOrder = [];
	employeeLockIds = [];
}

function installQueryDouble() {
	mockQuery.mockImplementation(
		async (sqlOrObject: unknown, params?: unknown) => {
			// Drizzle (mysql2 driver) calls client.query({ sql, rowsAsArray }, binds).
			if (sqlOrObject && typeof sqlOrObject === 'object') {
				const sqlText = String(
					'sql' in sqlOrObject ? (sqlOrObject.sql ?? '') : ''
				);
				const binds = Array.isArray(params) ? params : [];
				drizzleWrites.push({ sql: sqlText, binds });
				const isInsert = /insert into/i.test(sqlText);
				if (isInsert && sqlText.includes('client_billing_closes')) {
					scenario.closeRow = {
						id: 50,
						project_id: 10,
						closed_by: 46,
						closed_at: new Date('2026-04-10T10:00:00.000Z'),
					};
					return [{ insertId: 50, affectedRows: 1 }, []];
				}
				return [{ insertId: isInsert ? 71 : 0, affectedRows: 1 }, []];
			}

			const sqlText = String(sqlOrObject);
			stringSqlOrder.push(sqlText);
			const binds = (params ?? []) as unknown[];

			if (sqlText.includes('FROM payroll_runs')) {
				// Simulate a project-authorized deployment creation landing
				// while the close holds no project lock yet: it joins the
				// covering set here, before run/project acquisition below.
				if (scenario.lateCoveringEmployeeId && !scenario.lateCoveringApplied) {
					scenario.lateCoveringApplied = true;
					scenario.coveringEmployeeIds = [
						...scenario.coveringEmployeeIds,
						scenario.lateCoveringEmployeeId,
					].sort((a, b) => a - b);
				}
				return [[], []];
			}
			if (sqlText.includes('FROM projects WHERE')) {
				return [[{ id: 10 }], []];
			}
			if (sqlText.includes('FROM client_billing_close_lines')) {
				return [scenario.snapshotLines, []];
			}
			if (
				sqlText.includes('FROM client_billing_closes') &&
				sqlText.includes('JOIN client_billing_close_lines')
			) {
				const [deploymentId, , , effectiveMonth, nextMonth] = binds as [
					number,
					number,
					number,
					string,
					string?,
				];
				const hit = scenario.closes.some(
					(close) =>
						close.deployment_ids.includes(Number(deploymentId)) &&
						close.month >= String(effectiveMonth) &&
						(nextMonth === undefined || close.month < nextMonth)
				);
				return [hit ? [{ id: 50 }] : [], []];
			}
			if (sqlText.includes('FROM client_billing_closes')) {
				return [scenario.closeRow ? [scenario.closeRow] : [], []];
			}
			if (sqlText.includes('FROM client_billing_rates')) {
				if (sqlText.includes('effective_month > ?')) {
					const [deploymentId, effectiveMonth] = binds as [number, string];
					const next = scenario.rates
						.filter(
							(rate) =>
								rate.deployment_id === deploymentId &&
								rate.effective_month > effectiveMonth
						)
						.sort((a, b) =>
							a.effective_month.localeCompare(b.effective_month)
						)[0];
					return [next ? [{ effective_month: next.effective_month }] : [], []];
				}
				if (sqlText.includes('effective_month = ?')) {
					return [scenario.existingRateRow ? [{ id: 71 }] : [], []];
				}
				const [deploymentId, monthDate] = binds as [number, string];
				const applicable = scenario.rates
					.filter(
						(rate) =>
							rate.deployment_id === deploymentId &&
							rate.effective_month <= monthDate
					)
					.sort((a, b) =>
						b.effective_month.localeCompare(a.effective_month)
					)[0];
				return [
					applicable
						? [
								{
									rate: applicable.rate,
									effective_month: applicable.effective_month,
								},
							]
						: [],
					[],
				];
			}
			if (
				sqlText.includes('FROM employees') &&
				sqlText.includes('FOR UPDATE')
			) {
				const employeeId = Number(binds[0] ?? 77);
				employeeLockIds.push(employeeId);
				return [scenario.employeeExists ? [{ id: employeeId }] : [], []];
			}
			if (sqlText.includes('FROM client_deployment_reports')) {
				const [, workYear, workMonth] = binds as [number, number, number];
				return [
					scenario.cleanReports.filter(
						(report) =>
							report.work_year === workYear && report.work_month === workMonth
					),
					[],
				];
			}
			if (
				sqlText.includes('SELECT DISTINCT employee_id FROM client_deployments')
			) {
				return [
					scenario.coveringEmployeeIds.map((employee_id) => ({ employee_id })),
					[],
				];
			}
			if (
				sqlText.includes('FROM client_deployments') &&
				sqlText.includes('JOIN employees')
			) {
				return [scenario.listDeployments, []];
			}
			if (sqlText.includes('SELECT employee_id, project_id')) {
				return [
					scenario.deploymentById
						? [
								{
									employee_id: scenario.deploymentById.employee_id,
									project_id: scenario.deploymentById.project_id,
								},
							]
						: [],
					[],
				];
			}
			if (
				sqlText.includes('FROM client_deployments') &&
				sqlText.includes('WHERE id = ?') &&
				sqlText.includes('FOR UPDATE')
			) {
				return [scenario.deploymentById ? [scenario.deploymentById] : [], []];
			}
			if (sqlText.includes('FROM client_deployments')) {
				return [scenario.projectDeployments, []];
			}
			return [[], []];
		}
	);
}

function getRequest(month: string | null): Request {
	const url =
		month === null
			? 'http://localhost/api/projects/PRJ-10/deputation-billing'
			: `http://localhost/api/projects/PRJ-10/deputation-billing?month=${month}`;
	return new Request(url, { method: 'GET' });
}

function request(body: unknown): Request {
	return new Request(
		'http://localhost/api/projects/PRJ-10/deputation-billing',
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

describe('/api/projects/[id]/deputation-billing', () => {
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
		mockLoadSalaryProfileBatch.mockImplementation(
			async (_db: unknown, query: { ids?: number[]; period: unknown }) => ({
				period: query.period,
				as_of: '2026-04-01',
				data: Object.fromEntries(
					(query.ids ?? []).map((employeeId) => [
						String(employeeId),
						{ pay_terms: { hourly_wage: scenario.wages[employeeId] ?? null } },
					])
				),
				missing_ids: [],
			})
		);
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
		const body = await response.json();
		expect(body.code).toBe('invalid_month');
	});

	it('shows client rates without any wage keys to project readers', async () => {
		const response = await GET(getRequest('2026-04'), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.success).toBe(true);
		expect(body.data.month).toBe('2026-04');
		expect(body.data.permissions).toEqual({ edit_rates: false, close: false });
		const row = body.data.rows[0];
		expect(row).toMatchObject({
			deployment_id: 501,
			employee_id: 77,
			name: 'Asha Rao',
			hours: 100,
			state: 'confirmed',
			client_rate: 1000,
			client_amount: 100000,
			rate_effective_month: '2026-01',
		});
		expect('wage_rate' in row).toBe(false);
		expect('employee_cost' in row).toBe(false);
		expect('margin' in row).toBe(false);
		expect(body.data.close).toMatchObject({
			closed: false,
			can_close: true,
			total_hours: 100,
			total_client_amount: 100000,
			row_count: 1,
		});
	});

	it('discloses wage, cost and margin only with payroll:read', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollReader);

		const response = await GET(getRequest('2026-04'), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		const row = body.data.rows[0];
		expect(row.wage_rate).toBe(300);
		expect(row.employee_cost).toBe(30000);
		expect(row.margin).toBe(70000);
	});

	it('applies dated rates independently per effective month', async () => {
		scenario.rates = [
			{ deployment_id: 501, effective_month: '2026-01-01', rate: '1000.00' },
			{ deployment_id: 501, effective_month: '2026-04-01', rate: '1200.00' },
		];

		const january = await (await GET(getRequest('2026-01'), params())).json();
		const april = await (await GET(getRequest('2026-04'), params())).json();

		// January has no report in the double; the rate still resolves dated.
		expect(january.data.rows[0].client_rate).toBe(1000);
		expect(january.data.rows[0].rate_effective_month).toBe('2026-01');
		expect(april.data.rows[0].client_rate).toBe(1200);
		expect(april.data.rows[0].rate_effective_month).toBe('2026-04');
		expect(april.data.rows[0].client_amount).toBe(120000);
	});

	it('keeps missing rates null while an explicit zero rate stays zero', async () => {
		scenario.listDeployments = [
			deploymentListRow(),
			deploymentListRow({ id: 502, employee_id: 78, employee_code: 'EMP-78' }),
			deploymentListRow({ id: 503, employee_id: 79, employee_code: 'EMP-79' }),
		];
		scenario.cleanReports = [
			reportRow(),
			reportRow({
				id: 902,
				deployment_id: 502,
				employee_id: 78,
				hours: '50.00',
			}),
		];
		scenario.rates = [
			{ deployment_id: 501, effective_month: '2026-01-01', rate: '1000.00' },
			{ deployment_id: 503, effective_month: '2026-01-01', rate: '0.00' },
		];

		const response = await GET(getRequest('2026-04'), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		const byDeployment = new Map(
			body.data.rows.map((row: { deployment_id: number }) => [
				row.deployment_id,
				row,
			])
		);
		expect(byDeployment.get(502).client_rate).toBeNull();
		expect(byDeployment.get(502).client_amount).toBeNull();
		expect(byDeployment.get(503).client_rate).toBe(0);
		expect(byDeployment.get(503).hours).toBeNull();
		expect(body.data.close.can_close).toBe(false);
		expect(body.data.close.total_hours).toBeNull();
		expect(body.data.close.total_client_amount).toBeNull();
		expect(body.data.close.blockers).toEqual(
			expect.arrayContaining([
				{ deployment_id: 502, employee_id: 78, code: 'missing_client_rate' },
				{ deployment_id: 503, employee_id: 79, code: 'missing_hours' },
			])
		);
	});

	it('quotes no client amount or margin for unconfirmed hours and nulls both totals', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollReader);
		scenario.cleanReports = [
			reportRow({ confirmed_by: null, confirmed_at: null }),
		];

		const response = await GET(getRequest('2026-04'), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		const row = body.data.rows[0];
		expect(row).toMatchObject({
			hours: 100,
			state: 'unconfirmed',
			client_rate: 1000,
			client_amount: null,
			wage_rate: 300,
			employee_cost: null,
			margin: null,
		});
		expect(body.data.close).toMatchObject({
			can_close: false,
			total_hours: null,
			total_client_amount: null,
		});
		expect(body.data.close.blockers).toEqual([
			{ deployment_id: 501, employee_id: 77, code: 'unconfirmed_hours' },
		]);
	});

	it('keeps the confirmed-hours total numeric when only the client rate is missing', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollReader);
		scenario.rates = [];

		const response = await GET(getRequest('2026-04'), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		const row = body.data.rows[0];
		expect(row).toMatchObject({
			hours: 100,
			state: 'confirmed',
			client_rate: null,
			client_amount: null,
			employee_cost: 30_000,
			margin: null,
		});
		expect(body.data.close).toMatchObject({
			can_close: false,
			total_hours: 100,
			total_client_amount: null,
		});
	});

	it('keeps an explicit confirmed zero as a real zero in rows and totals', async () => {
		scenario.cleanReports = [reportRow({ hours: '0.00' })];

		const response = await GET(getRequest('2026-04'), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.rows[0]).toMatchObject({
			hours: 0,
			state: 'confirmed',
			client_amount: 0,
		});
		expect(body.data.close).toMatchObject({
			can_close: true,
			total_hours: 0,
			total_client_amount: 0,
		});
	});

	it('rejects set_rate from a read-only project user without writing', async () => {
		const response = await POST(
			request({
				operation: 'set_rate',
				deployment_id: 501,
				effective_month: '2026-05',
				rate: 1100,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(403);
		expect(body).toEqual({
			success: false,
			error: 'You do not have permission to access this project',
		});
		expect(mockCommit).not.toHaveBeenCalled();
		expect(drizzleWrites).toEqual([]);
	});

	it('rejects a null rate but accepts an explicit zero rate', async () => {
		mockGetCurrentUser.mockResolvedValue(editor);

		const rejected = await POST(
			request({
				operation: 'set_rate',
				deployment_id: 501,
				effective_month: '2026-05',
				rate: null,
			}),
			params()
		);
		expect(rejected.status).toBe(400);
		expect((await rejected.json()).code).toBe('invalid_rate');
		expect(mockCommit).not.toHaveBeenCalled();

		vi.clearAllMocks();
		installQueryDouble();
		const accepted = await POST(
			request({
				operation: 'set_rate',
				deployment_id: 501,
				effective_month: '2026-05',
				rate: 0,
			}),
			params()
		);
		const body = await accepted.json();

		expect(accepted.status).toBe(200);
		expect(body.data.operation).toBe('set_rate');
		expect(body.data.rate).toBe(0);
		expect(mockCommit).toHaveBeenCalledTimes(1);
		expect(
			drizzleWrites.some((write) => write.sql.includes('client_billing_rates'))
		).toBe(true);
	});

	it('lets Finance set rates through invoice update authority', async () => {
		mockGetCurrentUser.mockResolvedValue(finance);

		const response = await POST(
			request({
				operation: 'set_rate',
				deployment_id: 501,
				effective_month: '2026-05',
				rate: '1250.50',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.permissions).toEqual({ edit_rates: true, close: true });
		expect(mockCommit).toHaveBeenCalledTimes(1);
	});

	it('refuses a rate revision whose interval contains this assignment\u2019s closed month', async () => {
		mockGetCurrentUser.mockResolvedValue(editor);
		// April closed for deployment 501; the March revision governs
		// [2026-03, 2026-06), which contains April, so it would reprice it.
		scenario.rates = [
			{ deployment_id: 501, effective_month: '2026-01-01', rate: '1000.00' },
			{ deployment_id: 501, effective_month: '2026-06-01', rate: '1200.00' },
		];
		scenario.closes = [{ month: '2026-04-01', deployment_ids: [501] }];

		const response = await POST(
			request({
				operation: 'set_rate',
				deployment_id: 501,
				effective_month: '2026-03',
				rate: 1100,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('billing_closed');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
	});

	it('allows a rate revision when only another assignment closed that month', async () => {
		mockGetCurrentUser.mockResolvedValue(editor);
		// April closed for deployment 502 only; deployment 501's March
		// revision reprices no frozen line of its own.
		scenario.closes = [{ month: '2026-04-01', deployment_ids: [502] }];

		const response = await POST(
			request({
				operation: 'set_rate',
				deployment_id: 501,
				effective_month: '2026-03',
				rate: 1100,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.operation).toBe('set_rate');
		expect(mockCommit).toHaveBeenCalledTimes(1);
	});

	it('allows a rate revision in an interval already superseded before the closed month', async () => {
		mockGetCurrentUser.mockResolvedValue(editor);
		// April closed for deployment 501, but the April dated rate already
		// supersedes a March revision: [2026-03, 2026-04) never priced April.
		scenario.rates = [
			{ deployment_id: 501, effective_month: '2026-01-01', rate: '1000.00' },
			{ deployment_id: 501, effective_month: '2026-04-01', rate: '1200.00' },
		];
		scenario.closes = [{ month: '2026-04-01', deployment_ids: [501] }];

		const response = await POST(
			request({
				operation: 'set_rate',
				deployment_id: 501,
				effective_month: '2026-03',
				rate: 1100,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.operation).toBe('set_rate');
		expect(mockCommit).toHaveBeenCalledTimes(1);
	});

	it('locks a covering employee whose deployment appears before the project lock is won', async () => {
		mockGetCurrentUser.mockResolvedValue(finance);
		// Employee 78's deployment is created (project-authorized) after the
		// close begins but before it wins the project lock: the double adds
		// it at the payroll-run lock, ahead of project acquisition.
		scenario.lateCoveringEmployeeId = 78;
		scenario.projectDeployments = [
			deploymentRow(),
			deploymentRow({ id: 502, employee_id: 78 }),
		];
		scenario.cleanReports = [
			reportRow(),
			reportRow({ id: 902, deployment_id: 502, employee_id: 78 }),
		];
		scenario.rates = [
			{ deployment_id: 501, effective_month: '2026-01-01', rate: '1000.00' },
			{ deployment_id: 502, effective_month: '2026-01-01', rate: '1000.00' },
		];
		scenario.wages = { 77: 300, 78: 300 };
		scenario.snapshotLines = [
			snapshotLineRow(),
			snapshotLineRow({
				deployment_id: 502,
				employee_id: 78,
				report_id: 902,
				report_fingerprint: 'fingerprint-902',
				employee_code: 'EMP-78',
			}),
		];

		const response = await POST(
			request({ operation: 'close', month: '2026-04' }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.close.row_count).toBe(2);
		// Both covering employees were locked ascending, including the one
		// discovered only after acquisition...
		expect(employeeLockIds).toEqual([77, 78]);
		// ...because discovery ran after the project lock, not before it.
		const projectLockIndex = stringSqlOrder.findIndex(
			(sqlText) =>
				sqlText.includes('FROM projects WHERE') &&
				sqlText.includes('FOR UPDATE')
		);
		const discoveryIndex = stringSqlOrder.findIndex((sqlText) =>
			sqlText.includes('SELECT DISTINCT employee_id FROM client_deployments')
		);
		expect(projectLockIndex).toBeGreaterThanOrEqual(0);
		expect(discoveryIndex).toBeGreaterThan(projectLockIndex);
	});

	it('refuses close from section edit alone (Finance only)', async () => {
		mockGetCurrentUser.mockResolvedValue(editor);

		const response = await POST(
			request({ operation: 'close', month: '2026-04' }),
			params()
		);

		expect(response.status).toBe(403);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(drizzleWrites).toEqual([]);
	});

	it('blocks close on a missing client rate and writes nothing', async () => {
		mockGetCurrentUser.mockResolvedValue(finance);
		scenario.rates = [];

		const response = await POST(
			request({ operation: 'close', month: '2026-04' }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('missing_client_rate');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(
			drizzleWrites.some((write) => write.sql.includes('client_billing_closes'))
		).toBe(false);
	});

	it('closes billing and returns the frozen snapshot statement', async () => {
		mockGetCurrentUser.mockResolvedValue(finance);
		scenario.snapshotLines = [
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
		];

		const response = await POST(
			request({ operation: 'close', month: '2026-04' }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.operation).toBe('close');
		expect(body.data.close).toMatchObject({
			closed: true,
			month: '2026-04',
			total_hours: 100,
			total_client_amount: 100000,
			row_count: 1,
		});
		expect(body.data.rows[0]).toMatchObject({
			deployment_id: 501,
			hours: 100,
			client_rate: 1000,
			client_amount: 100000,
			state: 'confirmed',
		});
		// Finance without payroll:read still receives no wage keys.
		expect('wage_rate' in body.data.rows[0]).toBe(false);
		expect(mockCommit).toHaveBeenCalledTimes(1);
		expect(
			drizzleWrites.some(
				(write) =>
					write.sql.includes('client_billing_closes') &&
					/insert/i.test(write.sql)
			)
		).toBe(true);
		expect(
			drizzleWrites.some(
				(write) =>
					write.sql.includes('client_billing_close_lines') &&
					/insert/i.test(write.sql)
			)
		).toBe(true);
	});

	it('locks the project row by project_id when the row has no id', async () => {
		mockGetCurrentUser.mockResolvedValue(editor);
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
				operation: 'set_rate',
				deployment_id: 501,
				effective_month: '2026-05',
				rate: 1100,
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

	it('rejects unknown POST fields with 400', async () => {
		mockGetCurrentUser.mockResolvedValue(editor);

		const response = await POST(
			request({
				operation: 'set_rate',
				deployment_id: 501,
				effective_month: '2026-05',
				rate: 10,
				wage_rate: 5,
			}),
			params()
		);

		expect(response.status).toBe(400);
		expect((await response.json()).code).toBe('unknown_field');
		expect(mockCommit).not.toHaveBeenCalled();
	});
});
