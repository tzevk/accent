import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextResponse } from 'next/server';

const {
	mockExecute,
	mockRelease,
	mockEnd,
	mockQuery,
	mockBeginTransaction,
	mockCommit,
	mockRollback,
} = vi.hoisted(() => ({
	mockExecute: vi.fn(),
	mockRelease: vi.fn(),
	mockEnd: vi.fn(),
	mockQuery: vi.fn(),
	mockBeginTransaction: vi.fn(),
	mockCommit: vi.fn(),
	mockRollback: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	dbConnect: vi.fn().mockResolvedValue({
		execute: mockExecute,
		release: mockRelease,
		end: mockEnd,
		beginTransaction: mockBeginTransaction,
		commit: mockCommit,
		rollback: mockRollback,
	}),
	query: (...args: unknown[]) => mockQuery(...args),
}));

let currentMockUser: Record<string, unknown> | null = null;

vi.mock('@/utils/api-permissions', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('@/utils/api-permissions')>();
	return {
		...actual,
		getCurrentUser: vi.fn().mockImplementation(async () => currentMockUser),
		ensurePermission: vi.fn().mockImplementation(async () => {
			if (!currentMockUser) {
				return NextResponse.json(
					{ success: false, error: 'Unauthorized' },
					{ status: 401 }
				);
			}
			return { authorized: true, user: currentMockUser };
		}),
		invalidateUserCache: vi.fn(),
		canModifyTargetUser: vi.fn().mockReturnValue({ allowed: true }),
		validateUserGrants: vi.fn().mockResolvedValue({ allowed: true }),
	};
});

// Load routes after mocks initialize, outside timed requests.
const usersRoute = await import('@/app/api/users/route');
const userRoute = await import('@/app/api/users/[id]/route');
const usersListRoute = await import('@/app/api/users/list/route');
const employeesRoute = await import('@/app/api/employees/route');
const employeesListRoute = await import('@/app/api/employees/list/route');
const employeeRoute = await import('@/app/api/employees/[id]/route');

describe('SEC-07 — Password Hash and Sensitive PII Leakage Protection', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockExecute.mockReset();
		currentMockUser = {
			id: 1,
			username: 'admin',
			is_super_admin: 1,
			role_id: 1,
			role: { id: 1, hierarchy: 100 },
			merged_permissions: [
				'users:read',
				'users:create',
				'users:update',
				'users:delete',
				'employees:read',
				'employees:create',
				'employees:update',
				'employees:delete',
			],
		};
	});

	describe('User Endpoints — password_hash Exclusion', () => {
		it('GET /api/users does not expose password_hash', async () => {
			mockExecute.mockResolvedValueOnce([
				[
					{
						id: 10,
						username: 'alice',
						email: 'alice@example.com',
						full_name: 'Alice',
						is_active: 1,
						status: 'active',
					},
				],
			]); // SELECT users
			mockExecute.mockResolvedValueOnce([[{ total: 1 }]]); // COUNT

			const { GET } = usersRoute;
			const req = new Request('http://localhost/api/users');
			const res = await GET(req);

			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.data[0]).not.toHaveProperty('password_hash');
		});

		it('POST /api/users does not expose password_hash', async () => {
			mockExecute
				.mockResolvedValueOnce([[]]) // duplicate username/email lookup
				.mockResolvedValueOnce([
					[
						{
							id: 10,
							first_name: 'New',
							last_name: 'User',
							emp_email: 'new@example.com',
							department: 'Engineering',
						},
					],
				]) // live Employee lookup
				.mockResolvedValueOnce([[{ id: 10 }]]) // locked Employee
				.mockResolvedValueOnce([[]]) // no existing account owner
				.mockResolvedValueOnce([{ insertId: 25 }]) // insert account
				.mockResolvedValueOnce([
					[
						{
							id: 25,
							username: 'newuser',
							email: 'new@example.com',
							full_name: 'New User',
							is_active: 1,
							status: 'active',
						},
					],
				]); // created account response

			const { POST } = usersRoute;
			const req = new Request('http://localhost/api/users', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					username: 'newuser',
					password: 'secretPassword123',
					email: 'new@example.com',
					employee_id: 10,
				}),
			});

			const res = await POST(req);
			expect(res.status).toBe(201);
			const body = await res.json();
			expect(body.data).not.toHaveProperty('password_hash');
		});

		it('PUT /api/users does not expose password_hash', async () => {
			mockExecute.mockResolvedValueOnce([[{ id: 25, role_id: 1 }]]); // existing user
			mockExecute.mockResolvedValueOnce([{ affectedRows: 1 }]); // UPDATE
			mockExecute.mockResolvedValueOnce([
				[
					{
						id: 25,
						username: 'updated_user',
						email: 'up@example.com',
						full_name: 'Updated User',
					},
				],
			]); // SELECT updated user

			const { PUT } = usersRoute;
			const req = new Request('http://localhost/api/users', {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					id: 25,
					full_name: 'Updated User',
				}),
			});

			const res = await PUT(req);
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.data).not.toHaveProperty('password_hash');
		});

		it('GET /api/users/[id] does not expose password_hash', async () => {
			mockExecute.mockResolvedValueOnce([
				[
					{
						id: 10,
						username: 'target',
						email: 'target@example.com',
						full_name: 'Target',
					},
				],
			]);

			const { GET } = userRoute;
			const req = new Request('http://localhost/api/users/10');
			const res = await GET(req, { params: Promise.resolve({ id: '10' }) });

			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.data).not.toHaveProperty('password_hash');
		});

		it('GET /api/users/list does not expose password_hash', async () => {
			mockExecute.mockResolvedValueOnce([
				[
					{
						id: 10,
						username: 'alice',
						full_name: 'Alice',
					},
				],
			]); // users
			mockExecute.mockResolvedValueOnce([[{ total: 1 }]]); // count
			mockExecute.mockResolvedValueOnce([
				[{ total: 1, active: 1, inactive: 0, admins: 0 }],
			]); // stats

			const { GET } = usersListRoute;
			const req = new Request('http://localhost/api/users/list');
			const res = await GET(req);

			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.data[0]).not.toHaveProperty('password_hash');
		});
	});

	describe('Employee Endpoints — Bank, PAN, Aadhaar PII Protection', () => {
		it('GET /api/employees excludes bank_account_no, bank_ifsc, pan, aadhar from the response', async () => {
			mockExecute.mockResolvedValueOnce([[{ total: 1 }]]); // COUNT
			mockExecute.mockResolvedValueOnce([
				[
					{
						id: 1,
						employee_id: 'ATS001',
						first_name: 'John',
						last_name: 'Doe',
						email: 'john@example.com',
						department: 'Engineering',
					},
				],
			]); // SELECT employees
			mockExecute.mockResolvedValueOnce([[{ department: 'Engineering' }]]); // departments
			mockExecute.mockResolvedValueOnce([[{ workplace: 'Office' }]]); // workplaces

			const { GET } = employeesRoute;
			const req = new Request('http://localhost/api/employees');
			const res = await GET(req);

			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.employees[0]).not.toHaveProperty('bank_account_no');
			expect(body.employees[0]).not.toHaveProperty('bank_ifsc');
			expect(body.employees[0]).not.toHaveProperty('pan');
			expect(body.employees[0]).not.toHaveProperty('aadhar');
		});

		it('GET /api/employees/list excludes bank_account_no, bank_ifsc, pan, aadhar from the response', async () => {
			mockExecute.mockResolvedValueOnce([
				[
					{
						id: 1,
						employee_id: 'ATS001',
						first_name: 'John',
						last_name: 'Doe',
						email: 'john@example.com',
					},
				],
			]); // SELECT employees
			mockExecute.mockResolvedValueOnce([[{ total: 1 }]]); // count
			mockExecute.mockResolvedValueOnce([[{ department: 'Engineering' }]]); // departments
			mockExecute.mockResolvedValueOnce([[{ workplace: 'Office' }]]); // workplaces
			mockExecute.mockResolvedValueOnce([
				[{ total: 1, active: 1, inactive: 0, terminated: 0 }],
			]); // stats

			const { GET } = employeesListRoute;
			const req = new Request('http://localhost/api/employees/list');
			const res = await GET(req);

			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.employees[0]).not.toHaveProperty('bank_account_no');
			expect(body.employees[0]).not.toHaveProperty('bank_ifsc');
			expect(body.employees[0]).not.toHaveProperty('pan');
			expect(body.employees[0]).not.toHaveProperty('aadhar');
		});

		it('GET /api/employees/[id] strips bank_account_no, pan, aadhar for non-payroll/non-privileged users', async () => {
			currentMockUser = {
				id: 8,
				username: 'regular_employee',
				is_super_admin: 0,
				employee_id: 88, // different employee ID
				merged_permissions: ['employees:read'], // lacks payroll:read
			};

			mockExecute.mockResolvedValueOnce([
				[
					{
						id: 99,
						employee_id: 'ATS099',
						first_name: 'Target',
						last_name: 'Colleague',
						email: 'target@example.com',
						bank_account_no: '123456789012',
						bank_ifsc: 'HDFC0001234',
						pan: 'ABCDE1234F',
						aadhar: '987654321098',
					},
				],
			]);

			const { GET } = employeeRoute;
			const req = new Request('http://localhost/api/employees/99');
			const res = await GET(req, { params: Promise.resolve({ id: '99' }) });

			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.data.first_name).toBe('Target');
			expect(body.data).not.toHaveProperty('bank_account_no');
			expect(body.data).not.toHaveProperty('bank_ifsc');
			expect(body.data).not.toHaveProperty('pan');
			expect(body.data).not.toHaveProperty('aadhar');
		});

		it('GET /api/employees/[id] preserves financial details when requested by super admin', async () => {
			currentMockUser = {
				id: 1,
				username: 'admin',
				is_super_admin: 1,
				merged_permissions: ['employees:read'],
			};

			mockExecute.mockResolvedValueOnce([
				[
					{
						id: 99,
						employee_id: 'ATS099',
						first_name: 'Target',
						last_name: 'Colleague',
						email: 'target@example.com',
						bank_account_no: '123456789012',
						bank_ifsc: 'HDFC0001234',
						pan: 'ABCDE1234F',
						aadhar: '987654321098',
					},
				],
			]);

			const { GET } = employeeRoute;
			const req = new Request('http://localhost/api/employees/99');
			const res = await GET(req, { params: Promise.resolve({ id: '99' }) });

			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.data.bank_account_no).toBe('123456789012');
			expect(body.data.pan).toBe('ABCDE1234F');
			expect(body.data.aadhar).toBe('987654321098');
		});

		it('GET /api/employees/[id] preserves financial details when employee views their own profile', async () => {
			currentMockUser = {
				id: 15,
				username: 'self_user',
				is_super_admin: 0,
				employee_id: 99, // matches employee ID
				merged_permissions: ['employees:read'],
			};

			mockExecute.mockResolvedValueOnce([
				[
					{
						id: 99,
						employee_id: 'ATS099',
						first_name: 'Self',
						last_name: 'User',
						email: 'self@example.com',
						bank_account_no: '123456789012',
						bank_ifsc: 'HDFC0001234',
						pan: 'ABCDE1234F',
						aadhar: '987654321098',
					},
				],
			]);

			const { GET } = employeeRoute;
			const req = new Request('http://localhost/api/employees/99');
			const res = await GET(req, { params: Promise.resolve({ id: '99' }) });

			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.data.bank_account_no).toBe('123456789012');
			expect(body.data.pan).toBe('ABCDE1234F');
		});
	});
});
