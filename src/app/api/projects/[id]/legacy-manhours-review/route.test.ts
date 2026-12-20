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
// default so the DB double can stay focused on the stored legacy rows.
vi.mock('@/lib/project-rights', async (importOriginal) => {
	const actual = await importOriginal<typeof ProjectRightsModule>();
	return { ...actual, loadLeadPolicy: mockLoadLeadPolicy };
});

// The dated Salary Profile batch seam returns scenario wages; the real
// resolution is payroll's, review only consumes the dated hourly wage.
vi.mock('@/lib/salary-profile-directory', async (importOriginal) => {
	const actual = await importOriginal<typeof SalaryDirectoryModule>();
	return { ...actual, loadSalaryProfileBatch: mockLoadSalaryProfileBatch };
});

// Dynamic import is required here: vi.mock registrations above must be in
// place before the route module loads its database/auth dependencies.
const { GET, POST } =
	await import('@/app/api/projects/[id]/legacy-manhours-review/route');

const project = {
	id: 10,
	project_id: 'PRJ-10',
	project_code: 'CODE-10',
	name: 'Alpha Project',
	status: 'Ongoing',
	project_team: '[]',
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

const payrollUpdater = {
	id: 48,
	email: 'hr@example.com',
	is_super_admin: 0,
	permissions: [],
	role_permissions: [],
	merged_permissions: ['projects:update', 'payroll:update'],
	field_permissions: {
		projectScopes: { projects: { read: 'all', update: 'all' } },
	},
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

function employeeRow(overrides: Record<string, unknown> = {}) {
	return {
		id: 77,
		employee_code: 'EMP077',
		first_name: 'Asha',
		last_name: 'Rao',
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
		revision: 1,
		entered_by: 48,
		entered_at: new Date('2026-04-05T10:00:00.000Z'),
		confirmed_by: null,
		confirmed_at: null,
		updated_at: new Date('2026-04-05T10:00:00.000Z'),
		...overrides,
	};
}

const annualStoredList = [
	{
		id: 1,
		employee_id: 'EMP077',
		employee_name: 'Asha Rao',
		salary_type: 'monthly',
		rate_employee: '300',
		rate_client: '450',
		monthly_hours: { apr: '100', may: '0' },
	},
];

interface Scenario {
	storedList: unknown[];
	employees: Array<Record<string, unknown>>;
	payrollRunsByMonth: Record<string, string>;
	closedBillingMonths: string[];
	allDeployments: Array<Record<string, unknown>>;
	deploymentsByEmployee: Array<Record<string, unknown>>;
	deploymentById: Record<string, unknown> | null;
	reports: Array<Record<string, unknown>>;
	rates: Array<{
		deployment_id: number;
		effective_month: string;
		rate: string;
	}>;
	ledgerRows: Array<Record<string, unknown>>;
	wage: number | null;
}

let scenario: Scenario;
let drizzleWrites: { sql: string; binds: unknown[] }[];
let stringSqlOrder: string[];
let nextLedgerId: number;

function resetScenario() {
	scenario = {
		storedList: annualStoredList,
		employees: [
			employeeRow(),
			employeeRow({
				id: 78,
				employee_code: 'EMP078',
				first_name: 'Bala',
				last_name: 'Dev',
			}),
		],
		payrollRunsByMonth: {},
		closedBillingMonths: [],
		allDeployments: [],
		deploymentsByEmployee: [],
		deploymentById: null,
		reports: [],
		rates: [],
		ledgerRows: [],
		wage: 275,
	};
	drizzleWrites = [];
	stringSqlOrder = [];
	nextLedgerId = 61;
}

/**
 * Parse a Drizzle INSERT into a stored row. Drizzle emits every table
 * column (id first) with literal `default` for unset values, and binds
 * only for `?` placeholders — so binds must be consumed by walking the
 * VALUES tokens, not by column index.
 */
function insertColumns(
	sqlText: string,
	binds: unknown[]
): Record<string, unknown> | null {
	const match = /insert into `([^`]+)` \(([^)]+)\) values \(([^)]*)\)/i.exec(
		sqlText
	);
	if (!match) return null;
	const columns = match[2]
		.split(',')
		.map((column) => column.trim().replace(/`/g, ''));
	const tokens = match[3]
		.split(',')
		.map((token) => token.trim())
		.filter((token) => token !== '');
	const row: Record<string, unknown> = {};
	let bindIndex = 0;
	tokens.forEach((token, index) => {
		const column = columns[index];
		if (!column) return;
		if (token === '?') {
			row[column] = binds[bindIndex++] ?? null;
		} else {
			row[column] = null;
		}
	});
	return row;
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
				if (!isInsert) return [{ insertId: 0, affectedRows: 1 }, []];

				if (sqlText.includes('legacy_manhour_adoptions')) {
					const row = insertColumns(sqlText, binds);
					const id = nextLedgerId++;
					if (row) {
						scenario.ledgerRows.push({
							...row,
							id,
							adopted_at: new Date('2026-04-10T10:00:00.000Z'),
						});
					}
					return [{ insertId: id, affectedRows: 1 }, []];
				}
				if (sqlText.includes('client_deployments')) {
					const row = insertColumns(sqlText, binds);
					if (row) {
						const deployment = {
							id: 501,
							employee_id: row.employee_id,
							project_id: row.project_id,
							start_month: row.start_month,
							end_month: row.end_month,
							created_by: row.created_by,
						};
						scenario.deploymentById = deployment;
						scenario.allDeployments = [deployment];
						scenario.deploymentsByEmployee = [deployment];
					}
					return [{ insertId: 501, affectedRows: 1 }, []];
				}
				if (sqlText.includes('client_deployment_reports')) {
					const row = insertColumns(sqlText, binds);
					if (row) {
						scenario.reports.push({
							...reportRow(),
							...row,
							id: 901,
							month: row.month,
						});
					}
					return [{ insertId: 901, affectedRows: 1 }, []];
				}
				if (sqlText.includes('client_billing_rates')) {
					const row = insertColumns(sqlText, binds);
					if (row) {
						scenario.rates.push({
							deployment_id: Number(row.deployment_id),
							effective_month: String(row.effective_month),
							rate: String(row.rate),
						});
					}
					return [{ insertId: 71, affectedRows: 1 }, []];
				}
				return [{ insertId: 71, affectedRows: 1 }, []];
			}

			const sqlText = String(sqlOrObject);
			stringSqlOrder.push(sqlText);
			const binds = (params ?? []) as unknown[];

			if (sqlText.includes('FROM payroll_runs')) {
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
			if (sqlText.includes('project_manhours_list')) {
				return [
					[{ project_manhours_list: JSON.stringify(scenario.storedList) }],
					[],
				];
			}
			if (sqlText.includes('FROM legacy_manhour_adoptions')) {
				if (sqlText.includes('legacy_row_id = ?')) {
					const [projectId, token, year, month] = binds as [
						number,
						string,
						number,
						number,
					];
					return [
						scenario.ledgerRows.filter(
							(row) =>
								row.project_id === projectId &&
								row.legacy_row_id === token &&
								row.work_year === year &&
								row.work_month === month
						),
						[],
					];
				}
				const [projectId, year, month] = binds as [number, number, number];
				return [
					scenario.ledgerRows.filter(
						(row) =>
							row.project_id === projectId &&
							row.work_year === year &&
							row.work_month === month
					),
					[],
				];
			}
			if (sqlText.includes('FROM client_billing_closes')) {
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
				if (sqlText.includes('month >=')) {
					const date = String(binds[1] ?? '');
					const closed = scenario.closedBillingMonths.some(
						(key) => `${key}-01` >= date
					);
					return [closed ? [{ id: 50 }] : [], []];
				}
				const [projectId, workYear, workMonth] = binds as [
					number,
					number,
					number,
				];
				void projectId;
				const key = `${workYear}-${String(workMonth).padStart(2, '0')}`;
				return [
					scenario.closedBillingMonths.includes(key) ? [{ id: 50 }] : [],
					[],
				];
			}
			if (sqlText.includes('FROM projects') && sqlText.includes('FOR UPDATE')) {
				return [[{ id: 10 }], []];
			}
			if (sqlText.includes('FROM client_billing_rates')) {
				if (sqlText.includes('effective_month = ?')) {
					return [[], []];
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
				const employeeId = Number(binds[0]);
				const exists = scenario.employees.some(
					(employee) => employee.id === employeeId
				);
				return [exists ? [{ id: employeeId }] : [], []];
			}
			if (sqlText.includes('FROM employees')) {
				if (sqlText.includes('CONCAT_WS')) {
					const names = new Set(binds.map((bind) => String(bind)));
					return [
						scenario.employees.filter((employee) =>
							names.has(
								`${employee.first_name} ${employee.last_name}`.toLowerCase()
							)
						),
						[],
					];
				}
				if (sqlText.includes('employee_id IN')) {
					const codes = new Set(binds.map((bind) => String(bind)));
					return [
						scenario.employees.filter((employee) =>
							codes.has(String(employee.employee_code))
						),
						[],
					];
				}
				const ids = new Set(binds.map((bind) => Number(bind)));
				return [
					scenario.employees.filter((employee) => ids.has(Number(employee.id))),
					[],
				];
			}
			if (sqlText.includes('FROM client_deployment_reports')) {
				const [deploymentId, workYear, workMonth] = binds as [
					number,
					number,
					number,
				];
				return [
					scenario.reports.filter(
						(report) =>
							report.deployment_id === deploymentId &&
							report.work_year === workYear &&
							report.work_month === workMonth
					),
					[],
				];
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
				sqlText.includes('FROM client_deployments') &&
				sqlText.includes('WHERE employee_id = ?') &&
				sqlText.includes('FOR UPDATE')
			) {
				return [scenario.deploymentsByEmployee, []];
			}
			if (sqlText.includes('DATE_FORMAT(start_month')) {
				return [scenario.deploymentById ? [scenario.deploymentById] : [], []];
			}
			if (sqlText.includes('FROM client_deployments')) {
				const [employeeId, date, endDate] = binds as [number, string, string];
				void endDate;
				return [
					scenario.allDeployments.filter((deployment) => {
						const start = String(deployment.start_month);
						const end = deployment.end_month
							? String(deployment.end_month)
							: null;
						return (
							deployment.employee_id === employeeId &&
							start <= date &&
							(end === null || end >= date)
						);
					}),
					[],
				];
			}
			return [[], []];
		}
	);
}

function getRequest(month: string | null): Request {
	const url =
		month === null
			? 'http://localhost/api/projects/PRJ-10/legacy-manhours-review'
			: `http://localhost/api/projects/PRJ-10/legacy-manhours-review?month=${month}`;
	return new Request(url, { method: 'GET' });
}

function postRequest(body: unknown): Request {
	return new Request(
		'http://localhost/api/projects/PRJ-10/legacy-manhours-review',
		{
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		}
	);
}

function openBody(overrides: Record<string, unknown> = {}) {
	return {
		legacy_row_id: 'id:1',
		employee_id: 77,
		month: '2026-04',
		disposition: 'open',
		evidence_reference: 'DEP-006 April verified',
		...overrides,
	};
}

function params(id = 'PRJ-10') {
	return { params: Promise.resolve({ id }) };
}

function drizzleInsertCount(table: string): number {
	return drizzleWrites.filter(
		(write) => /insert into/i.test(write.sql) && write.sql.includes(table)
	).length;
}

describe('/api/projects/[id]/legacy-manhours-review', () => {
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
						{
							source: 'employee_salary_profile',
							agreement_id: 9,
							pay_terms: { hourly_wage: scenario.wage },
						},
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
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body.code).toBe('invalid_month');
	});

	it('yields the original row without wage keys to a project reader', async () => {
		const response = await GET(getRequest('2026-04'), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.month).toBe('2026-04');
		expect(body.data.can_review).toBe(false);
		expect(body.data.can_view_wage).toBe(false);
		expect(body.data.rows).toHaveLength(1);
		const row = body.data.rows[0];
		expect(row).toMatchObject({
			legacy_row_id: 'id:1',
			employee_id: 77,
			employee_code: 'EMP077',
			employee_name: 'Asha Rao',
			employee_match: 'matched',
			source_month_key: 'apr',
			hours: 100,
			rate_client: 450,
			disposition_hint: 'open',
			adoption: null,
		});
		expect('rate_employee' in row).toBe(false);
		expect('salary_profile_hourly_wage' in row).toBe(false);
		expect('salary_profile_id' in row).toBe(false);
	});

	it('shows the legacy wage and dated Salary Profile evidence only with payroll:read', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollReader);

		const response = await GET(getRequest('2026-04'), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.can_view_wage).toBe(true);
		expect(body.data.can_review).toBe(false);
		const row = body.data.rows[0];
		expect(row.rate_employee).toBe(300);
		expect(row.salary_profile_hourly_wage).toBe(275);
		expect(row.salary_profile_id).toBe(9);
	});

	it('matches annual hours by month-of-year, keeps explicit zero, and flags missing', async () => {
		// The stored `apr` key carries no year: the same stored hours surface
		// for any April until POST confirms the exact year.
		const april2027 = await (await GET(getRequest('2027-04'), params())).json();
		expect(april2027.data.rows[0].hours).toBe(100);

		const may = await (await GET(getRequest('2026-05'), params())).json();
		expect(may.data.rows[0].hours).toBe(0);
		expect(may.data.rows[0].source_month_key).toBe('may');

		const june = await (await GET(getRequest('2026-06'), params())).json();
		expect(june.data.rows[0].hours).toBeNull();
	});

	it('hints reconciliation_only for closed months', async () => {
		scenario.payrollRunsByMonth = { '2026-04': 'finalized' };

		const payrollClosed = await (
			await GET(getRequest('2026-04'), params())
		).json();
		expect(payrollClosed.data.rows[0].disposition_hint).toBe(
			'reconciliation_only'
		);

		scenario.payrollRunsByMonth = {};
		scenario.closedBillingMonths = ['2026-04'];
		const billingClosed = await (
			await GET(getRequest('2026-04'), params())
		).json();
		expect(billingClosed.data.rows[0].disposition_hint).toBe(
			'reconciliation_only'
		);
	});

	it('reports an unmatched stored employee without inventing an id', async () => {
		scenario.storedList = [
			{
				id: 2,
				employee_id: 'EMP999',
				employee_name: 'Ghost Person',
				rate_client: '100',
				monthly_hours: { apr: '10' },
			},
		];

		const response = await GET(getRequest('2026-04'), params());
		const body = await response.json();

		const row = body.data.rows[0];
		expect(row.employee_id).toBeNull();
		expect(row.employee_match).toBe('unmatched');
		expect(row.employee_name).toBe('Ghost Person');
	});

	it('denies recording a review without HR or Finance authority', async () => {
		const response = await POST(postRequest(openBody()), params());
		const body = await response.json();

		expect(response.status).toBe(403);
		expect(body).toEqual({
			success: false,
			error: 'You do not have permission to access this project',
		});
		expect(mockBeginTransaction).not.toHaveBeenCalled();
	});

	it('rejects unknown fields and invalid dispositions before any transaction', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollUpdater);

		const unknown = await POST(postRequest(openBody({ hours: 100 })), params());
		expect(unknown.status).toBe(400);
		expect((await unknown.json()).code).toBe('unknown_field');

		const invalid = await POST(
			postRequest(openBody({ disposition: 'promote' })),
			params()
		);
		expect(invalid.status).toBe(400);
		expect((await invalid.json()).code).toBe('invalid_disposition');
		expect(mockBeginTransaction).not.toHaveBeenCalled();
	});

	it('seeds an open month from stored values without touching the legacy list', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollUpdater);

		const response = await POST(postRequest(openBody()), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data).toMatchObject({
			adoption_id: 61,
			legacy_row_id: 'id:1',
			employee_id: 77,
			month: '2026-04',
			disposition: 'open',
			evidence_reference: 'DEP-006 April verified',
			already_adopted: false,
			deployment_id: 501,
			report_id: 901,
			seeded_hours: true,
			seeded_client_rate: true,
			adopted_by: 48,
		});
		expect(drizzleInsertCount('client_deployments')).toBe(1);
		expect(drizzleInsertCount('client_deployment_reports')).toBe(1);
		expect(drizzleInsertCount('client_billing_rates')).toBe(1);
		expect(drizzleInsertCount('legacy_manhour_adoptions')).toBe(1);
		// The stored legacy column is read-only here: no project write at all.
		expect(
			drizzleWrites.some((write) => /update `?projects`?/i.test(write.sql))
		).toBe(false);
		expect(stringSqlOrder.some((sql) => /^\s*UPDATE projects/i.test(sql))).toBe(
			false
		);
		expect(mockCommit).toHaveBeenCalledTimes(1);
	});

	it('replays an identical POST idempotently and refuses varied terms', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollUpdater);

		const first = await POST(postRequest(openBody()), params());
		expect(first.status).toBe(200);
		const writesAfterFirst = drizzleInsertCount('legacy_manhour_adoptions');

		const replay = await POST(postRequest(openBody()), params());
		const replayBody = await replay.json();
		expect(replay.status).toBe(200);
		expect(replayBody.data.already_adopted).toBe(true);
		expect(replayBody.data.adoption_id).toBe(61);
		expect(drizzleInsertCount('legacy_manhour_adoptions')).toBe(
			writesAfterFirst
		);
		expect(drizzleInsertCount('client_deployments')).toBe(1);

		const varied = await POST(
			postRequest(openBody({ evidence_reference: 'A different reference' })),
			params()
		);
		const variedBody = await varied.json();
		expect(varied.status).toBe(409);
		expect(variedBody.code).toBe('already_adopted');
		expect(mockRollback).toHaveBeenCalled();
	});

	it('seeds an explicit zero hour month as recorded hours', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollUpdater);

		const response = await POST(
			postRequest(openBody({ month: '2026-05' })),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.seeded_hours).toBe(true);
		const reportInsert = drizzleWrites.find((write) =>
			write.sql.includes('client_deployment_reports')
		);
		expect(reportInsert?.binds).toContain('0.00');
	});

	it('refuses open adoption when hours are missing, but records reconciliation', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollUpdater);

		const refused = await POST(
			postRequest(openBody({ month: '2026-06' })),
			params()
		);
		const refusedBody = await refused.json();
		expect(refused.status).toBe(400);
		expect(refusedBody.code).toBe('hours_missing');
		expect(drizzleInsertCount('legacy_manhour_adoptions')).toBe(0);

		const recorded = await POST(
			postRequest(
				openBody({ month: '2026-06', disposition: 'reconciliation_only' })
			),
			params()
		);
		const recordedBody = await recorded.json();
		expect(recorded.status).toBe(200);
		expect(recordedBody.data).toMatchObject({
			disposition: 'reconciliation_only',
			already_adopted: false,
			deployment_id: null,
			report_id: null,
			seeded_hours: false,
			seeded_client_rate: false,
		});
		expect(drizzleInsertCount('client_deployments')).toBe(0);
	});

	it('refuses open adoption into payroll-closed and billing-closed months', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollUpdater);
		scenario.payrollRunsByMonth = { '2026-04': 'paid' };

		const payroll = await POST(postRequest(openBody()), params());
		const payrollBody = await payroll.json();
		expect(payroll.status).toBe(409);
		expect(payrollBody.code).toBe('payroll_closed');

		scenario.payrollRunsByMonth = {};
		scenario.closedBillingMonths = ['2026-04'];
		const billing = await POST(postRequest(openBody()), params());
		const billingBody = await billing.json();
		expect(billing.status).toBe(409);
		expect(billingBody.code).toBe('billing_closed');
		expect(drizzleInsertCount('client_deployments')).toBe(0);

		const recorded = await POST(
			postRequest(openBody({ disposition: 'reconciliation_only' })),
			params()
		);
		expect(recorded.status).toBe(200);
	});

	it('refuses a confirmed employee that contradicts the stored row', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollUpdater);

		const mismatch = await POST(
			postRequest(openBody({ employee_id: 78 })),
			params()
		);
		const mismatchBody = await mismatch.json();
		expect(mismatch.status).toBe(409);
		expect(mismatchBody.code).toBe('employee_mismatch');

		const missing = await POST(
			postRequest(openBody({ employee_id: 999 })),
			params()
		);
		const missingBody = await missing.json();
		expect(missing.status).toBe(404);
		expect(missingBody.code).toBe('employee_not_found');

		const unknownRow = await POST(
			postRequest(openBody({ legacy_row_id: 'id:999' })),
			params()
		);
		const unknownBody = await unknownRow.json();
		expect(unknownRow.status).toBe(404);
		expect(unknownBody.code).toBe('legacy_row_not_found');
	});

	it('refuses open adoption when canonical hours already differ', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollUpdater);
		scenario.allDeployments = [deploymentRow()];
		scenario.deploymentById = deploymentRow();
		scenario.deploymentsByEmployee = [deploymentRow()];
		scenario.reports = [reportRow({ hours: '90.00' })];

		const response = await POST(postRequest(openBody()), params());
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('existing_report_differs');
		expect(drizzleInsertCount('client_deployments')).toBe(0);
		expect(drizzleInsertCount('legacy_manhour_adoptions')).toBe(0);
	});

	it('reuses canonical deployment, report and rate when values already match', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollUpdater);
		scenario.allDeployments = [deploymentRow()];
		scenario.deploymentById = deploymentRow();
		scenario.reports = [reportRow()];
		scenario.rates = [
			{ deployment_id: 501, effective_month: '2026-01-01', rate: '450.00' },
		];

		const response = await POST(postRequest(openBody()), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data).toMatchObject({
			deployment_id: 501,
			report_id: 901,
			seeded_hours: false,
			seeded_client_rate: false,
		});
		expect(drizzleInsertCount('client_deployments')).toBe(0);
		expect(drizzleInsertCount('client_deployment_reports')).toBe(0);
		expect(drizzleInsertCount('client_billing_rates')).toBe(0);
		expect(drizzleInsertCount('legacy_manhour_adoptions')).toBe(1);
	});

	it('keeps dated grouped entries in their own month', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollUpdater);
		scenario.storedList = [
			{
				month: '2026-03',
				entries: [
					{
						id: 5,
						employee_id: 'EMP077',
						employee_name: 'Asha Rao',
						rate: '300',
						rate_client: '450',
						hours: 80,
					},
				],
			},
		];

		const aprilView = await (await GET(getRequest('2026-04'), params())).json();
		expect(aprilView.data.rows).toHaveLength(0);

		const mismatch = await POST(
			postRequest(openBody({ legacy_row_id: 'eid:0:5' })),
			params()
		);
		const mismatchBody = await mismatch.json();
		expect(mismatch.status).toBe(409);
		expect(mismatchBody.code).toBe('source_month_mismatch');

		const march = await POST(
			postRequest(openBody({ legacy_row_id: 'eid:0:5', month: '2026-03' })),
			params()
		);
		const marchBody = await march.json();
		expect(march.status).toBe(200);
		expect(marchBody.data.month).toBe('2026-03');
		expect(marchBody.data.seeded_hours).toBe(true);
	});

	it('lets Finance record a reconciliation-only review', async () => {
		mockGetCurrentUser.mockResolvedValue(finance);
		scenario.payrollRunsByMonth = { '2026-04': 'finalized' };

		const response = await POST(
			postRequest(openBody({ disposition: 'reconciliation_only' })),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.disposition).toBe('reconciliation_only');
		expect(body.data.already_adopted).toBe(false);
	});
});
