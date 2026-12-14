import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ProjectRightsModule from '@/lib/project-rights';
import { clientDeploymentFingerprint } from '@/server/client-deployments';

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
// default so the DB double can stay focused on deployment/report rows.
vi.mock('@/lib/project-rights', async (importOriginal) => {
	const actual = await importOriginal<typeof ProjectRightsModule>();
	return { ...actual, loadLeadPolicy: mockLoadLeadPolicy };
});

// Dynamic import is required here: vi.mock registrations above must be in
// place before the route module loads its database/auth dependencies.
const { GET, POST } =
	await import('@/app/api/projects/[id]/client-deployments/route');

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

const hrEditor = {
	id: 44,
	email: 'hr@example.com',
	is_super_admin: 0,
	permissions: [],
	role_permissions: [],
	merged_permissions: ['projects:update', 'payroll:update'],
	field_permissions: { projectScopes: { projects: { update: 'all' } } },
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

function deploymentRow(overrides: Record<string, unknown> = {}) {
	return {
		id: 501,
		employee_id: 77,
		project_id: 10,
		start_month: '2026-04-01',
		end_month: '2027-03-01',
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
		hours: '0.00',
		revision: 1,
		entered_by: 42,
		entered_at: new Date('2026-04-05T10:00:00.000Z'),
		confirmed_by: null,
		confirmed_at: null,
		updated_at: new Date('2026-04-05T10:00:00.000Z'),
		...overrides,
	};
}

interface Scenario {
	employeeExists: boolean;
	projectExists: boolean;
	deploymentsByEmployee: Record<string, unknown>[];
	deploymentById: Record<string, unknown> | null;
	reportForMonth: Record<string, unknown> | null;
	listDeployments: Record<string, unknown>[];
	listReports: Record<string, unknown>[];
	payrollRunsByMonth: Record<string, string>;
	/** YYYY-MM months whose client billing is closed (#521). */
	closedBillingMonths: string[];
	nextDeploymentId: number;
	nextReportId: number;
}

let scenario: Scenario;
let drizzleWrites: { sql: string; binds: unknown[] }[];
let stringSqlOrder: string[];

function resetScenario() {
	scenario = {
		employeeExists: true,
		projectExists: true,
		deploymentsByEmployee: [],
		deploymentById: deploymentRow(),
		reportForMonth: null,
		listDeployments: [],
		listReports: [],
		payrollRunsByMonth: {},
		closedBillingMonths: [],
		nextDeploymentId: 501,
		nextReportId: 901,
	};
	drizzleWrites = [];
	stringSqlOrder = [];
}

function installQueryDouble() {
	mockQuery.mockImplementation(
		async (sqlOrObject: unknown, params?: unknown) => {
			// Drizzle (mysql2 driver) calls client.query({ sql, rowsAsArray }, binds):
			// the SQL options carry no values, so capture the second argument.
			if (sqlOrObject && typeof sqlOrObject === 'object') {
				const sqlText = String(
					'sql' in sqlOrObject ? (sqlOrObject.sql ?? '') : ''
				);
				drizzleWrites.push({
					sql: sqlText,
					binds: Array.isArray(params) ? params : [],
				});
				const isInsert = /insert into/i.test(sqlText);
				const insertId = sqlText.includes('client_deployment_reports')
					? scenario.nextReportId
					: scenario.nextDeploymentId;
				return [{ insertId: isInsert ? insertId : 0, affectedRows: 1 }, []];
			}

			const sqlText = String(sqlOrObject);
			stringSqlOrder.push(sqlText);

			if (sqlText.includes('FROM payroll_runs')) {
				const binds = (params ?? []) as unknown[];
				if (sqlText.includes('BETWEEN')) {
					const [startNum, endNum] = binds as [number, number];
					const rows = Object.entries(scenario.payrollRunsByMonth)
						.filter(([key]) => {
							const num = Number(key.replace('-', ''));
							return num >= startNum && num <= endNum;
						})
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([key, status]) => {
							const [y, m] = key.split('-');
							return {
								id: 55,
								month: Number(m),
								year: Number(y),
								run_number: 1,
								status,
							};
						});
					return [rows, []];
				}
				const [monthNum, year] = binds as [number, number];
				const status =
					scenario.payrollRunsByMonth[
						`${year}-${String(monthNum).padStart(2, '0')}`
					];
				return [
					status
						? [{ id: 55, month: monthNum, year, run_number: 1, status }]
						: [],
					[],
				];
			}
			if (sqlText.includes('FROM client_billing_closes')) {
				const binds = (params ?? []) as unknown[];
				if (sqlText.includes('BETWEEN')) {
					const [, startNum, endNum] = binds as [number, number, number];
					const rows = scenario.closedBillingMonths
						.filter((key) => {
							const num = Number(key.replace('-', ''));
							return num >= startNum && num <= endNum;
						})
						.sort()
						.map((key) => {
							const [y, m] = key.split('-');
							return { work_year: Number(y), work_month: Number(m) };
						});
					return [rows, []];
				}
				const [projectId, workYear, workMonth] = binds as [
					number,
					number,
					number,
				];
				void projectId;
				const key = `${workYear}-${String(workMonth).padStart(2, '0')}`;
				return [
					scenario.closedBillingMonths.includes(key) ? [{ id: 1 }] : [],
					[],
				];
			}
			if (
				sqlText.includes('FROM employees') &&
				sqlText.includes('FOR UPDATE')
			) {
				return [scenario.employeeExists ? [{ id: 77 }] : [], []];
			}
			if (sqlText.includes('FROM projects')) {
				return [scenario.projectExists ? [{ id: 10 }] : [], []];
			}
			if (
				sqlText.includes('FROM client_deployment_reports') &&
				sqlText.includes('FOR UPDATE')
			) {
				return [scenario.reportForMonth ? [scenario.reportForMonth] : [], []];
			}
			if (sqlText.includes('FROM client_deployment_reports')) {
				return [scenario.listReports, []];
			}
			if (sqlText.includes('JOIN employees')) {
				return [scenario.listDeployments, []];
			}
			if (
				sqlText.includes('FROM client_deployments') &&
				sqlText.includes('WHERE employee_id = ?') &&
				sqlText.includes('FOR UPDATE')
			) {
				return [scenario.deploymentsByEmployee, []];
			}
			if (
				sqlText.includes('SELECT employee_id, project_id') &&
				sqlText.includes('FROM client_deployments')
			) {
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
				sqlText.includes('DATE_FORMAT(start_month') &&
				sqlText.includes('FROM client_deployments')
			) {
				return [scenario.deploymentById ? [scenario.deploymentById] : [], []];
			}
			return [[], []];
		}
	);
}

function request(body: unknown, method = 'POST'): Request {
	return new Request(
		'http://localhost/api/projects/PRJ-10/client-deployments',
		{
			method,
			headers: { 'content-type': 'application/json' },
			...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
		}
	);
}

function params(id = 'PRJ-10') {
	return { params: Promise.resolve({ id }) };
}

describe('/api/projects/[id]/client-deployments', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockExecute.mockReset();
		mockQuery.mockReset();
		resetScenario();
		installQueryDouble();

		mockDbConnect.mockResolvedValue(mockDb);
		mockGetCurrentUser.mockResolvedValue(editor);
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

		const response = await GET(request(null, 'GET'), params());

		expect(response.status).toBe(401);
		expect(mockDbConnect).not.toHaveBeenCalled();
	});

	it('denies an outsider with the generic project body', async () => {
		mockGetCurrentUser.mockResolvedValue(outsider);

		const response = await GET(request(null, 'GET'), params());
		const body = await response.json();

		expect(response.status).toBe(403);
		expect(body).toEqual({
			success: false,
			error: 'You do not have permission to access this project',
		});
		expect(mockQuery).not.toHaveBeenCalled();
	});

	it('shows missing months, an explicit zero and confirmed hours, with no pay figures', async () => {
		mockGetCurrentUser.mockResolvedValue(reader);
		scenario.listDeployments = [
			{
				...deploymentRow(),
				employee_code: 'EMP077',
				first_name: 'Asha',
				last_name: 'Rao',
				email: 'asha@example.com',
			},
		];
		scenario.listReports = [
			reportRow({ hours: '0.00', revision: 1 }),
			reportRow({
				id: 902,
				work_month: 5,
				month: '2026-05-01',
				hours: '160.00',
				revision: 2,
				confirmed_by: 44,
				// MariaDB rendering (no ISO `T`/zone, no fractional seconds),
				// unlike the ISO string the expectation below hashes with:
				// neither rendering is fingerprint identity.
				confirmed_at: '2026-05-06 09:00:00',
			}),
		];

		const response = await GET(request(null, 'GET'), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.can_edit).toBe(false);
		expect(body.data.can_confirm).toBe(false);
		const [deployment] = body.data.deployments;
		expect(deployment.employee_name).toBe('Asha Rao');
		expect(deployment.start_month).toBe('2026-04');
		expect(deployment.end_month).toBe('2027-03');
		expect(deployment.expected_months).toHaveLength(12);
		expect(deployment.expected_months[0]).toMatchObject({
			month_key: '2026-04',
			state: 'unconfirmed',
			hours: 0,
			explicit_zero: true,
			revision: 1,
		});
		expect(deployment.expected_months[1]).toMatchObject({
			month_key: '2026-05',
			state: 'confirmed',
			hours: 160,
			revision: 2,
		});
		expect(deployment.expected_months[1].fingerprint).toBe(
			clientDeploymentFingerprint({
				deployment_id: 501,
				employee_id: 77,
				project_id: 10,
				month_key: '2026-05',
				hours: 160,
				revision: 2,
				confirmed_by: 44,
				confirmed_at: '2026-05-06T09:00:00.000Z',
				entered_by: 42,
			})
		);
		expect(deployment.expected_months[2].fingerprint).toBeNull();
		expect(deployment.expected_months[2]).toMatchObject({
			month_key: '2026-06',
			state: 'missing',
			hours: null,
			revision: null,
		});
		const serialized = JSON.stringify(body);
		expect(serialized).not.toContain('rate_employee');
		expect(serialized).not.toContain('wage');
		expect(serialized).not.toContain('salary');
		expect(serialized).not.toContain('margin');
	});

	it('marks can_confirm only for payroll:update holders', async () => {
		mockGetCurrentUser.mockResolvedValue(hrEditor);
		scenario.listDeployments = [];

		const response = await GET(request(null, 'GET'), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.can_confirm).toBe(true);
		expect(body.data.can_edit).toBe(true);
	});

	it('creates a deployment under the employee lock', async () => {
		scenario.deploymentsByEmployee = [];
		scenario.payrollRunsByMonth = {
			'2026-04': 'draft',
			'2026-06': 'processing',
		};

		const response = await POST(
			request({
				operation: 'create_deployment',
				employee_id: 77,
				start_month: '2026-04',
				end_month: '2026-09',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.deployment).toEqual({
			deployment_id: 501,
			employee_id: 77,
			project_id: 10,
			start_month: '2026-04',
			end_month: '2026-09',
		});
		expect(mockBeginTransaction).toHaveBeenCalledTimes(1);
		expect(mockCommit).toHaveBeenCalledTimes(1);
		expect(mockRollback).not.toHaveBeenCalled();
		expect(drizzleWrites).toHaveLength(1);
		expect(drizzleWrites[0]?.sql).toContain('insert into `client_deployments`');
		expect(drizzleWrites[0]?.binds).toEqual([
			77,
			10,
			'2026-04-01',
			'2026-09-01',
			42,
		]);

		const runLockAt = stringSqlOrder.findIndex((sqlText) =>
			sqlText.includes('FROM payroll_runs')
		);
		const projectLockAt = stringSqlOrder.findIndex(
			(sqlText) =>
				sqlText.includes('FROM projects') && sqlText.includes('FOR UPDATE')
		);
		const employeeLockAt = stringSqlOrder.findIndex(
			(sqlText) =>
				sqlText.includes('FROM employees') && sqlText.includes('FOR UPDATE')
		);
		expect(runLockAt).toBeGreaterThanOrEqual(0);
		// Shared lock order: run -> project -> employee -> deployments.
		expect(projectLockAt).toBeGreaterThan(runLockAt);
		expect(employeeLockAt).toBeGreaterThan(projectLockAt);
		const deploymentLockAt = stringSqlOrder.findIndex(
			(sqlText) =>
				sqlText.includes('FROM client_deployments') &&
				sqlText.includes('FOR UPDATE')
		);
		expect(employeeLockAt).toBeGreaterThanOrEqual(0);
		expect(deploymentLockAt).toBeGreaterThan(employeeLockAt);
	});

	it('creates a deployment under the baseline project_id key layout', async () => {
		// Baseline projects table has no `id` column: auth resolves the
		// project identity from `project_id`, and the step-0b project lock
		// must select that same schema-resolved column (`project_id AS id`)
		// instead of an unconditional `id` that does not exist there.
		mockExecute.mockImplementation(async (sqlText: string) =>
			sqlText.includes('FROM projects p')
				? [
						[
							{
								project_id: 10,
								project_code: 'CODE-10',
								name: 'Alpha Project',
								status: 'Ongoing',
								project_team: '[]',
							},
						],
						[],
					]
				: [[], []]
		);
		scenario.deploymentsByEmployee = [];

		const response = await POST(
			request({
				operation: 'create_deployment',
				employee_id: 77,
				start_month: '2026-04',
				end_month: '2026-09',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.deployment).toMatchObject({
			employee_id: 77,
			project_id: 10,
		});
		expect(
			stringSqlOrder.some((sqlText) =>
				sqlText.includes(
					'SELECT project_id AS id FROM projects WHERE project_id = ?'
				)
			)
		).toBe(true);
		expect(drizzleWrites[0]?.binds).toEqual([
			77,
			10,
			'2026-04-01',
			'2026-09-01',
			42,
		]);
	});

	it('records and confirms under the baseline project_id key layout', async () => {
		// Same baseline auth identity as the creation case: record and
		// confirm must pass the auth-resolved column to the project lock.
		mockExecute.mockImplementation(async (sqlText: string) =>
			sqlText.includes('FROM projects p')
				? [
						[
							{
								project_id: 10,
								project_code: 'CODE-10',
								name: 'Alpha Project',
								status: 'Ongoing',
								project_team: '[]',
							},
						],
						[],
					]
				: [[], []]
		);
		scenario.reportForMonth = reportRow({ hours: '40.00', revision: 1 });

		const recordResponse = await POST(
			request({
				operation: 'record_hours',
				deployment_id: 501,
				month: '2026-04',
				hours: 40,
			}),
			params()
		);
		expect(recordResponse.status).toBe(200);

		mockGetCurrentUser.mockResolvedValue(hrEditor);
		const confirmResponse = await POST(
			request({
				operation: 'confirm_report',
				deployment_id: 501,
				month: '2026-04',
				// The double returns the same revision-1 row for both calls.
				expected_revision: 1,
			}),
			params()
		);
		expect(confirmResponse.status).toBe(200);

		const projectLockSql = stringSqlOrder.filter((sqlText) =>
			sqlText.includes('FROM projects')
		);
		expect(projectLockSql.length).toBeGreaterThanOrEqual(2);
		expect(
			projectLockSql.every((sqlText) =>
				sqlText.includes(
					'SELECT project_id AS id FROM projects WHERE project_id = ?'
				)
			)
		).toBe(true);
	});

	it('refuses an overlapping deployment with 409 and writes nothing', async () => {
		scenario.deploymentsByEmployee = [
			deploymentRow({ start_month: '2026-01-01', end_month: '2026-06-01' }),
		];

		const response = await POST(
			request({
				operation: 'create_deployment',
				employee_id: 77,
				start_month: '2026-03',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('deployment_overlap');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(drizzleWrites).toHaveLength(0);
	});

	it('refuses deployment creation over a finalized month', async () => {
		scenario.deploymentsByEmployee = [];
		scenario.payrollRunsByMonth = { '2026-06': 'finalized' };

		const response = await POST(
			request({
				operation: 'create_deployment',
				employee_id: 77,
				start_month: '2026-04',
				end_month: '2026-09',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('payroll_run_locked');
		expect(body.error).toContain('2026-06');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(drizzleWrites).toHaveLength(0);

		const runLockAt = stringSqlOrder.findIndex((sqlText) =>
			sqlText.includes('FROM payroll_runs')
		);
		const employeeLockAt = stringSqlOrder.findIndex(
			(sqlText) =>
				sqlText.includes('FROM employees') && sqlText.includes('FOR UPDATE')
		);
		expect(runLockAt).toBeGreaterThanOrEqual(0);
		expect(employeeLockAt).toBe(-1);
	});

	it('rejects an end month before the start month before opening a transaction', async () => {
		const response = await POST(
			request({
				operation: 'create_deployment',
				employee_id: 77,
				start_month: '2026-09',
				end_month: '2026-04',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body.code).toBe('invalid_range');
		expect(mockBeginTransaction).not.toHaveBeenCalled();
	});

	it('records an explicit zero as an unconfirmed report', async () => {
		scenario.reportForMonth = null;

		const response = await POST(
			request({
				operation: 'record_hours',
				deployment_id: 501,
				month: '2026-04',
				hours: 0,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.report).toMatchObject({
			report_id: 901,
			month_key: '2026-04',
			hours: 0,
			explicit_zero: true,
			state: 'unconfirmed',
			revision: 1,
			confirmed_at: null,
		});
		expect(body.data.report.fingerprint).toBe(
			clientDeploymentFingerprint({
				deployment_id: 501,
				employee_id: 77,
				project_id: 10,
				month_key: '2026-04',
				hours: 0,
				revision: 1,
				confirmed_by: null,
				confirmed_at: null,
				entered_by: 42,
			})
		);
		expect(drizzleWrites[0]?.binds).toEqual([
			501,
			77,
			10,
			2026,
			4,
			'2026-04-01',
			'0.00',
			1,
			42,
		]);
	});

	it('requires hours to be present: absent, blank and negative values are 400', async () => {
		for (const payload of [
			{ operation: 'record_hours', deployment_id: 501, month: '2026-04' },
			{
				operation: 'record_hours',
				deployment_id: 501,
				month: '2026-04',
				hours: '',
			},
			{
				operation: 'record_hours',
				deployment_id: 501,
				month: '2026-04',
				hours: -1,
			},
		]) {
			const response = await POST(request(payload), params());
			const body = await response.json();
			expect(response.status).toBe(400);
			expect(body.code).toBe('invalid_hours');
		}
		expect(mockBeginTransaction).not.toHaveBeenCalled();
		expect(drizzleWrites).toHaveLength(0);
	});

	it('clears confirmation and bumps revision when confirmed hours are edited', async () => {
		scenario.reportForMonth = reportRow({
			hours: '160.00',
			revision: 2,
			confirmed_by: 44,
			confirmed_at: new Date('2026-04-06T09:00:00.000Z'),
		});

		const response = await POST(
			request({
				operation: 'record_hours',
				deployment_id: 501,
				month: '2026-04',
				hours: '120.50',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.report).toMatchObject({
			hours: 120.5,
			state: 'unconfirmed',
			revision: 3,
			version: 3,
			confirmed_by: null,
			confirmed_at: null,
		});
		const previousFingerprint = clientDeploymentFingerprint({
			deployment_id: 501,
			employee_id: 77,
			project_id: 10,
			month_key: '2026-04',
			hours: 160,
			revision: 2,
			confirmed_by: 44,
			confirmed_at: '2026-04-06T09:00:00.000Z',
			entered_by: 42,
		});
		expect(body.data.report.fingerprint).not.toBe(previousFingerprint);
		expect(body.data.report.fingerprint).toBe(
			clientDeploymentFingerprint({
				deployment_id: 501,
				employee_id: 77,
				project_id: 10,
				month_key: '2026-04',
				hours: 120.5,
				revision: 3,
				confirmed_by: null,
				confirmed_at: null,
				entered_by: 42,
			})
		);
		expect(drizzleWrites[0]?.sql).toContain(
			'update `client_deployment_reports`'
		);
		expect(drizzleWrites[0]?.binds).toEqual(['120.50', 3, 42, null, null, 901]);
	});

	it('refuses the same month name in the wrong year', async () => {
		scenario.reportForMonth = null;

		const response = await POST(
			request({
				operation: 'record_hours',
				deployment_id: 501,
				month: '2025-04',
				hours: 100,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(422);
		expect(body.code).toBe('report_outside_deployment');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(drizzleWrites).toHaveLength(0);
	});

	it('records a new year April separately from the previous April', async () => {
		scenario.deploymentById = deploymentRow({
			start_month: '2026-04-01',
			end_month: '2027-03-01',
		});
		scenario.reportForMonth = null;

		const response = await POST(
			request({
				operation: 'record_hours',
				deployment_id: 501,
				month: '2027-02',
				hours: 88,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.report).toMatchObject({
			work_year: 2027,
			work_month: 2,
			month_key: '2027-02',
			hours: 88,
		});
		expect(drizzleWrites[0]?.binds).toEqual([
			501,
			77,
			10,
			2027,
			2,
			'2027-02-01',
			'88.00',
			1,
			42,
		]);
	});

	it('refuses hour entry for a finalized payroll month', async () => {
		scenario.payrollRunsByMonth = { '2026-04': 'finalized' };
		scenario.reportForMonth = null;

		const response = await POST(
			request({
				operation: 'record_hours',
				deployment_id: 501,
				month: '2026-04',
				hours: 10,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('payroll_run_locked');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(drizzleWrites).toHaveLength(0);
	});

	it('denies hour entry to a read-only project user without opening a transaction', async () => {
		mockGetCurrentUser.mockResolvedValue(reader);

		const response = await POST(
			request({
				operation: 'record_hours',
				deployment_id: 501,
				month: '2026-04',
				hours: 10,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(403);
		expect(body.error).toBe(
			'You do not have permission to access this project'
		);
		expect(mockBeginTransaction).not.toHaveBeenCalled();
	});

	it('rejects pay-shaped fields as unknown to the operation', async () => {
		const response = await POST(
			request({
				operation: 'record_hours',
				deployment_id: 501,
				month: '2026-04',
				hours: 10,
				rate_employee: 500,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body.code).toBe('unknown_field');
		expect(mockBeginTransaction).not.toHaveBeenCalled();
	});

	it('denies confirmation without payroll:update', async () => {
		const response = await POST(
			request({
				operation: 'confirm_report',
				deployment_id: 501,
				month: '2026-04',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(403);
		expect(body.code).toBe('payroll_update_required');
		expect(mockBeginTransaction).not.toHaveBeenCalled();
	});

	it('confirms an explicit zero report for HR', async () => {
		mockGetCurrentUser.mockResolvedValue(hrEditor);
		scenario.reportForMonth = reportRow({ hours: '0.00', revision: 1 });

		const response = await POST(
			request({
				operation: 'confirm_report',
				deployment_id: 501,
				month: '2026-04',
				expected_revision: 1,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.report).toMatchObject({
			hours: 0,
			explicit_zero: true,
			state: 'confirmed',
			revision: 1,
			confirmed_by: 44,
		});
		expect(body.data.report.confirmed_at).toBeTruthy();
		expect(mockCommit).toHaveBeenCalledTimes(1);
	});

	it('keeps one fingerprint across POST and GET timestamp renderings', async () => {
		mockGetCurrentUser.mockResolvedValue(hrEditor);
		scenario.reportForMonth = reportRow({ hours: '160.00', revision: 2 });

		const unconfirmedFingerprint = clientDeploymentFingerprint({
			deployment_id: 501,
			employee_id: 77,
			project_id: 10,
			month_key: '2026-04',
			hours: 160,
			revision: 2,
			confirmed_by: null,
			confirmed_at: null,
			entered_by: 42,
		});

		const confirmed = await POST(
			request({
				operation: 'confirm_report',
				deployment_id: 501,
				month: '2026-04',
				expected_revision: 2,
			}),
			params()
		);
		const confirmedBody = await confirmed.json();

		expect(confirmed.status).toBe(200);
		expect(confirmedBody.data.report.state).toBe('confirmed');
		// Confirming changes the evidence hash...
		expect(confirmedBody.data.report.fingerprint).not.toBe(
			unconfirmedFingerprint
		);
		// ...and the JS-stamped POST fingerprint is the same identity a
		// MariaDB-rendered read produces (no ISO `T`/zone, second precision).
		expect(confirmedBody.data.report.fingerprint).toBe(
			clientDeploymentFingerprint({
				deployment_id: 501,
				employee_id: 77,
				project_id: 10,
				month_key: '2026-04',
				hours: 160,
				revision: 2,
				confirmed_by: 44,
				confirmed_at: '2026-04-06 09:12:34',
				entered_by: 42,
			})
		);

		scenario.listDeployments = [
			{
				...deploymentRow(),
				employee_code: 'EMP077',
				first_name: 'Asha',
				last_name: 'Rao',
				email: 'asha@example.com',
			},
		];
		scenario.listReports = [
			reportRow({
				hours: '160.00',
				revision: 2,
				entered_at: '2026-04-05 10:00:00',
				confirmed_by: 44,
				confirmed_at: '2026-04-06 09:12:34',
				updated_at: '2026-04-06 09:12:34',
			}),
		];
		const listed = await GET(request(null, 'GET'), params());
		const listedBody = await listed.json();
		const [deployment] = listedBody.data.deployments;
		const [april] = deployment.expected_months;
		expect(april).toMatchObject({
			month_key: '2026-04',
			state: 'confirmed',
			hours: 160,
			revision: 2,
			confirmed_by: 44,
		});
		expect(april.fingerprint).toBe(confirmedBody.data.report.fingerprint);

		// A later hours edit is still stale evidence, not a rendering quirk.
		expect(
			clientDeploymentFingerprint({
				deployment_id: 501,
				employee_id: 77,
				project_id: 10,
				month_key: '2026-04',
				hours: 120.5,
				revision: 3,
				confirmed_by: null,
				confirmed_at: null,
				entered_by: 42,
			})
		).not.toBe(april.fingerprint);
	});

	it('refuses confirmation of a stale revision', async () => {
		mockGetCurrentUser.mockResolvedValue(hrEditor);
		scenario.reportForMonth = reportRow({ revision: 3 });

		const response = await POST(
			request({
				operation: 'confirm_report',
				deployment_id: 501,
				month: '2026-04',
				expected_revision: 1,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('stale_revision');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(drizzleWrites).toHaveLength(0);
	});

	it('refuses confirmation for a paid payroll month', async () => {
		mockGetCurrentUser.mockResolvedValue(hrEditor);
		scenario.payrollRunsByMonth = { '2026-04': 'paid' };
		scenario.reportForMonth = reportRow({ hours: '40.00', revision: 1 });

		const response = await POST(
			request({
				operation: 'confirm_report',
				deployment_id: 501,
				month: '2026-04',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('payroll_run_locked');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(drizzleWrites).toHaveLength(0);
	});

	it('keeps a missing report missing: confirmation needs a recorded report', async () => {
		mockGetCurrentUser.mockResolvedValue(hrEditor);
		scenario.reportForMonth = null;

		const response = await POST(
			request({
				operation: 'confirm_report',
				deployment_id: 501,
				month: '2026-04',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(422);
		expect(body.code).toBe('report_missing');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(drizzleWrites).toHaveLength(0);
	});

	it('refuses hour entry for a billing-closed month even when payroll is still open', async () => {
		// Billing closed first (#521): payroll run is only a draft, so the
		// billing close alone must freeze the shared hours.
		scenario.closedBillingMonths = ['2026-04'];
		scenario.payrollRunsByMonth = { '2026-04': 'draft' };
		scenario.reportForMonth = reportRow({
			hours: '160.00',
			revision: 2,
			confirmed_by: 44,
			confirmed_at: new Date('2026-04-06T09:00:00.000Z'),
		});

		const response = await POST(
			request({
				operation: 'record_hours',
				deployment_id: 501,
				month: '2026-04',
				hours: 10,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('billing_closed');
		expect(body.error).toContain('2026-04');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(drizzleWrites).toHaveLength(0);
	});

	it('refuses confirmation for a billing-closed month even when payroll is still open', async () => {
		mockGetCurrentUser.mockResolvedValue(hrEditor);
		scenario.closedBillingMonths = ['2026-04'];
		scenario.payrollRunsByMonth = { '2026-04': 'draft' };
		scenario.reportForMonth = reportRow({ hours: '40.00', revision: 1 });

		const response = await POST(
			request({
				operation: 'confirm_report',
				deployment_id: 501,
				month: '2026-04',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('billing_closed');
		expect(body.error).toContain('2026-04');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(drizzleWrites).toHaveLength(0);
	});

	it('still records hours for an open month beside a billing-closed month', async () => {
		// No false positive: April billing is closed, May is untouched by
		// either close, so May hours record normally under the shared
		// run -> project -> employee lock order.
		scenario.closedBillingMonths = ['2026-04'];
		scenario.payrollRunsByMonth = { '2026-05': 'draft' };
		scenario.reportForMonth = null;

		const response = await POST(
			request({
				operation: 'record_hours',
				deployment_id: 501,
				month: '2026-05',
				hours: 88,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.report).toMatchObject({
			month_key: '2026-05',
			hours: 88,
			state: 'unconfirmed',
			revision: 1,
		});
		expect(mockCommit).toHaveBeenCalledTimes(1);

		const runLockAt = stringSqlOrder.findIndex((sqlText) =>
			sqlText.includes('FROM payroll_runs')
		);
		const projectLockAt = stringSqlOrder.findIndex(
			(sqlText) =>
				sqlText.includes('FROM projects') && sqlText.includes('FOR UPDATE')
		);
		const employeeLockAt = stringSqlOrder.findIndex(
			(sqlText) =>
				sqlText.includes('FROM employees') && sqlText.includes('FOR UPDATE')
		);
		expect(runLockAt).toBeGreaterThanOrEqual(0);
		expect(projectLockAt).toBeGreaterThan(runLockAt);
		expect(employeeLockAt).toBeGreaterThan(projectLockAt);
	});

	it('refuses deployment creation spanning a billing-closed month', async () => {
		scenario.closedBillingMonths = ['2026-06'];
		scenario.payrollRunsByMonth = {
			'2026-04': 'draft',
			'2026-06': 'draft',
		};
		scenario.deploymentsByEmployee = [];

		const response = await POST(
			request({
				operation: 'create_deployment',
				employee_id: 77,
				start_month: '2026-04',
				end_month: '2026-09',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('billing_closed');
		expect(body.error).toContain('2026-06');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(drizzleWrites).toHaveLength(0);
	});
});
