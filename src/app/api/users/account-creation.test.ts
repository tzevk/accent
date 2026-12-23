import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
	mockExecute,
	mockQuery,
	mockBeginTransaction,
	mockCommit,
	mockRollback,
	mockRelease,
	mockValidateGrants,
	mockHashPassword,
} = vi.hoisted(() => ({
	mockExecute: vi.fn(),
	mockQuery: vi.fn(),
	mockBeginTransaction: vi.fn(),
	mockCommit: vi.fn(),
	mockRollback: vi.fn(),
	mockRelease: vi.fn(),
	mockValidateGrants: vi.fn(),
	mockHashPassword: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	dbConnect: vi.fn().mockResolvedValue({
		execute: mockExecute,
		query: mockQuery,
		beginTransaction: mockBeginTransaction,
		commit: mockCommit,
		rollback: mockRollback,
		release: mockRelease,
	}),
}));
vi.mock('@/utils/api-permissions', async () => {
	const actual = await vi.importActual<
		typeof import('@/utils/api-permissions')
	>('@/utils/api-permissions');
	return {
		...actual,
		ensurePermission: vi
			.fn()
			.mockResolvedValue({ user: { id: 41 }, authorized: true }),
		validateUserGrants: mockValidateGrants,
	};
});
vi.mock('@/utils/password', () => ({ hashPassword: mockHashPassword }));

const creation = {
	username: 'new.employee',
	password: 'password',
	employee_id: 12,
	created_by: 999,
};

async function post(body = creation) {
	const { POST } = await import('@/app/api/users/route');
	return POST(
		new Request('http://localhost/api/users', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		})
	);
}

function insertedRecord() {
	const insert = mockExecute.mock.calls.find(([sql]) =>
		String(sql).includes('INSERT INTO users')
	);
	return {
		roleId: insert?.[1]?.[6],
		fullName: insert?.[1]?.[9],
		permissions: JSON.parse(String(insert?.[1]?.[7])) as string[],
	};
}

describe('POST /api/users account ownership', () => {
	beforeEach(() => {
		mockExecute.mockReset();
		mockQuery.mockReset();
		mockBeginTransaction.mockReset();
		mockCommit.mockReset();
		mockRollback.mockReset();
		mockRelease.mockReset();
		mockValidateGrants.mockReset();
		mockHashPassword.mockReset();
		mockValidateGrants.mockResolvedValue({ allowed: true });
		mockHashPassword.mockResolvedValue('hashed');
	});

	it('returns 409 and rolls back when an inactive account already owns the Employee', async () => {
		mockExecute
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([
				[{ id: 12, first_name: 'Ada', last_name: 'Lovelace' }],
			])
			.mockResolvedValueOnce([[{ id: 12 }]])
			.mockResolvedValueOnce([[{ id: 8 }]]);

		const response = await post();

		expect(response.status).toBe(409);
		expect(mockBeginTransaction).toHaveBeenCalledOnce();
		expect(mockRollback).toHaveBeenCalledOnce();
		expect(mockCommit).not.toHaveBeenCalled();
		expect(mockRelease).toHaveBeenCalledOnce();
	});
	it('rejects a non-number Employee ID before querying the database', async () => {
		const response = await post({
			...creation,
			employee_id: '12' as unknown as number,
		});

		expect(response.status).toBe(400);
		expect(mockExecute).not.toHaveBeenCalled();
		expect(mockHashPassword).not.toHaveBeenCalled();
	});

	it('rejects an Employee that is missing or deleted before account creation', async () => {
		mockExecute.mockResolvedValueOnce([[]]).mockResolvedValueOnce([[]]);

		const response = await post();

		expect(response.status).toBe(400);
		expect(mockHashPassword).not.toHaveBeenCalled();
		expect(mockBeginTransaction).not.toHaveBeenCalled();
		expect(mockExecute).toHaveBeenCalledTimes(2);
	});

	it('rolls back when an Employee is deleted before its transaction lock is acquired', async () => {
		mockExecute
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([
				[{ id: 12, first_name: 'Ada', last_name: 'Lovelace' }],
			])
			.mockResolvedValueOnce([[]]);

		const response = await post();

		expect(response.status).toBe(400);
		expect(mockBeginTransaction).toHaveBeenCalledOnce();
		expect(mockExecute).toHaveBeenCalledTimes(3);
		expect(mockRollback).toHaveBeenCalledOnce();
		expect(mockCommit).not.toHaveBeenCalled();
		expect(mockRelease).toHaveBeenCalledOnce();
	});

	it('preserves grant authorization and denies a disallowed creation', async () => {
		mockValidateGrants.mockResolvedValue({
			allowed: false,
			reason: 'Insufficient grants',
		});

		const response = await post();

		expect(response.status).toBe(403);
		expect(mockExecute).not.toHaveBeenCalled();
		expect(mockHashPassword).not.toHaveBeenCalled();
		expect(mockRelease).toHaveBeenCalledOnce();
	});

	it('rolls back and releases the connection when insertion fails', async () => {
		mockExecute
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([
				[{ id: 12, first_name: 'Ada', last_name: 'Lovelace' }],
			])
			.mockResolvedValueOnce([[{ id: 12 }]])
			.mockResolvedValueOnce([[]])
			.mockRejectedValueOnce(new Error('insert failed'));

		const response = await post();

		expect(response.status).toBe(500);
		expect(mockRollback).toHaveBeenCalledOnce();
		expect(mockRelease).toHaveBeenCalledOnce();
	});

	it('uses the authenticated actor for created_by and returns success only after commit', async () => {
		mockExecute
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([
				[{ id: 12, first_name: 'Ada', last_name: 'Lovelace' }],
			])
			.mockResolvedValueOnce([[{ id: 12 }]])
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([{ insertId: 15 }])
			.mockResolvedValueOnce([[{ id: 15, username: 'new.employee' }]]);

		const response = await post();

		expect(response.status).toBe(201);
		await expect(response.json()).resolves.toMatchObject({
			success: true,
			data: { id: 15, username: 'new.employee' },
		});
		const insert = mockExecute.mock.calls.find(([sql]) =>
			String(sql).includes('INSERT INTO users')
		);
		expect(insert?.[1]?.[10]).toBe(41);
		expect(mockCommit).toHaveBeenCalledOnce();
		expect(mockRollback).not.toHaveBeenCalled();
	});

	it('grants role-less linked employees only the fixed leaves read/create baseline', async () => {
		mockExecute
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([
				[{ id: 12, first_name: 'Ada', last_name: 'Lovelace' }],
			])
			.mockResolvedValueOnce([[{ id: 12 }]])
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([{ insertId: 20 }])
			.mockResolvedValueOnce([[{ id: 20, username: 'new.employee' }]]);

		const response = await post();

		expect(response.status).toBe(201);
		expect(mockValidateGrants.mock.calls[0][1]).toEqual(creation);
		const { permissions } = insertedRecord();
		expect(permissions).toEqual(['leaves:read', 'leaves:create']);
		expect(permissions).not.toContain('leaves:approve');
	});

	it('preserves explicit grants while adding missing leaves defaults for role-less employees', async () => {
		const explicit = ['attendance:read', 'leaves:read'];
		mockExecute
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([
				[{ id: 12, first_name: 'Ada', last_name: 'Lovelace' }],
			])
			.mockResolvedValueOnce([[{ id: 12 }]])
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([{ insertId: 21 }])
			.mockResolvedValueOnce([[{ id: 21, username: 'new.employee' }]]);

		const response = await post({ ...creation, permissions: explicit });

		expect(response.status).toBe(201);
		expect(mockValidateGrants.mock.calls[0][1]).toMatchObject({
			permissions: explicit,
		});
		const { permissions } = insertedRecord();
		expect(permissions).toHaveLength(3);
		expect(permissions).toEqual(
			expect.arrayContaining([...explicit, 'leaves:create'])
		);
		expect(permissions).not.toContain('leaves:approve');
	});

	it('does not add leaves defaults to role-less vendor accounts', async () => {
		mockExecute
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([
				[{ id: 7, vendor_name: 'Acme', contact_person: 'Vera' }],
			])
			.mockResolvedValueOnce([{ insertId: 22 }])
			.mockResolvedValueOnce([[{ id: 22, username: 'vendor.user' }]]);
		// Drizzle selects use mysql2 rowsAsArray: rows are selected value arrays.
		mockQuery
			.mockResolvedValueOnce([[[7]], []])
			.mockResolvedValueOnce([[], []]);

		const response = await post({
			username: 'vendor.user',
			password: 'password',
			account_type: 'vendor',
			vendor_id: 7,
			permissions: [],
		});

		expect(response.status).toBe(201);
		expect(mockBeginTransaction).toHaveBeenCalledOnce();
		expect(mockCommit).toHaveBeenCalledOnce();
		expect(insertedRecord().permissions).toEqual([]);
		expect(insertedRecord().fullName).toBe('Acme');
		expect(mockQuery).toHaveBeenCalledTimes(2);
	});

	it('locks the Vendor row and refuses a second account with 409', async () => {
		mockExecute
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([
				[{ id: 7, vendor_name: 'Acme', contact_person: 'Vera' }],
			]);
		mockQuery
			.mockResolvedValueOnce([[[7]], []])
			.mockResolvedValueOnce([[[22]], []]);

		const response = await post({
			username: 'vendor.second',
			password: 'password',
			account_type: 'vendor',
			vendor_id: 7,
			permissions: [],
		});

		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			success: false,
			error:
				'An account already owns this Vendor. Restore or manage the existing account.',
		});
		expect(mockBeginTransaction).toHaveBeenCalledOnce();
		expect(mockRollback).toHaveBeenCalledOnce();
		expect(mockCommit).not.toHaveBeenCalled();
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).includes('INSERT INTO users')
			)
		).toBe(false);
		expect(mockQuery).toHaveBeenCalledTimes(2);
		const [lockCall, ownerCall] = mockQuery.mock.calls;
		const lockSql = String(
			(lockCall[0] as { sql?: unknown } | undefined)?.sql ?? ''
		);
		expect(lockSql).toContain('from `vendors`');
		expect(lockSql).toContain('for update');
		expect(lockCall[1]).toEqual([7, 0]);
		const ownerSql = String(
			(ownerCall[0] as { sql?: unknown } | undefined)?.sql ?? ''
		);
		expect(ownerSql).toContain('from `users`');
		expect(ownerSql).toContain('`users`.`vendor_id` = ?');
		expect(ownerCall[1]).toEqual([7, 0, 1]);
	});

	it('does not add leaves defaults when an explicit role is assigned', async () => {
		mockExecute
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([
				[{ id: 12, first_name: 'Ada', last_name: 'Lovelace' }],
			])
			.mockResolvedValueOnce([[{ id: 3, department: 'Engineering' }]])
			.mockResolvedValueOnce([[{ id: 12 }]])
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([{ insertId: 23 }])
			.mockResolvedValueOnce([[{ id: 23, username: 'new.employee' }]]);

		const response = await post({
			...creation,
			role_id: 3,
			permissions: ['attendance:read'],
		});

		expect(response.status).toBe(201);
		const { roleId, permissions } = insertedRecord();
		expect(roleId).toBe(3);
		expect(permissions).toEqual(['attendance:read']);
	});
});
