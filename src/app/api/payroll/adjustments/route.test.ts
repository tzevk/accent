import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const mocks = vi.hoisted(() => ({
	mockDbConnect: vi.fn(),
	mockEnsurePermission: vi.fn(),
	mockExecute: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	dbConnect: mocks.mockDbConnect,
	withTransaction: vi.fn(),
}));
vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: mocks.mockEnsurePermission,
	RESOURCES: { PAYROLL: 'payroll' },
	PERMISSIONS: {
		READ: 'read',
		CREATE: 'create',
		UPDATE: 'update',
		DELETE: 'delete',
	},
}));

const { GET, POST } =
	await import('@/app/api/payroll/adjustments/route');

/** Authorized gate mirroring the real contract, actor user 9 included. */
const grant = (...keys: string[]) => {
	mocks.mockEnsurePermission.mockImplementation(
		async (_request: Request, resource: string, permission: string) =>
			keys.includes(`${resource}:${permission}`)
				? { authorized: true, response: null, user: { id: 9 } }
				: NextResponse.json(
						{ success: false, error: 'Forbidden: missing permission' },
						{ status: 403 }
					)
	);
};

interface StoredAdjustment {
	id: number;
	original_slip_id: number;
	employee_id: number;
	target_month: string;
	amount: number;
	reason: string;
	created_by: number;
	idempotency_key: string | null;
	applied_slip_id: number | null;
	applied_at: string | null;
}

const EMPLOYEES: Record<
	number,
	Record<string, unknown>
> = {
	7: {
		id: 7,
		isDelete: 0,
		joining_date: '2026-01-01',
		hire_date: null,
		exit_date: null,
		employee_name: 'Asha Rao',
		employee_code: 'EMP007',
	},
	8: {
		id: 8,
		isDelete: 0,
		joining_date: '2026-01-01',
		hire_date: null,
		exit_date: null,
		employee_name: 'Ravi Kumar',
		employee_code: 'EMP008',
	},
};

/** Stateful fake connection: one store, routed by the SQL the route issues. */
function fakeDb() {
	const state = {
		originals: new Map<number, Record<string, unknown>>(),
		store: [] as StoredAdjustment[],
		destinationSlip: null as Record<string, unknown> | null,
		runRow: null as Record<string, unknown> | null,
		nextId: 41,
		missFirstKeyLookup: false,
	};
	const dupEntry = () =>
		Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });

	const execute = vi.fn(async (sql: string, params: unknown[] = []) => {
		const text = String(sql);
		if (text.includes('INSERT INTO payroll_adjustments')) {
			const [
				original_slip_id,
				employee_id,
				target_month,
				amount,
				reason,
				created_by,
				idempotency_key,
			] = params as [
				number,
				number,
				string,
				number,
				string,
				number,
				string | null,
			];
			if (
				idempotency_key !== null &&
				state.store.some((row) => row.idempotency_key === idempotency_key)
			) {
				throw dupEntry();
			}
			const row: StoredAdjustment = {
				id: state.nextId++,
				original_slip_id,
				employee_id,
				target_month,
				amount,
				reason,
				created_by,
				idempotency_key,
				applied_slip_id: null,
				applied_at: null,
			};
			state.store.push(row);
			return [{ insertId: row.id, affectedRows: 1 }, undefined];
		}
		if (text.includes('WHERE pa.idempotency_key = ?')) {
			if (state.missFirstKeyLookup) {
				state.missFirstKeyLookup = false;
				return [[], undefined];
			}
			const row = state.store.find(
				(candidate) => candidate.idempotency_key === params[0]
			);
			return [row ? [row] : [], undefined];
		}
		if (text.includes('FROM payroll_adjustments pa')) {
			let rows = [...state.store];
			if (text.includes('pa.employee_id = ?')) {
				const employeeId = params.find(
					(value) => typeof value === 'number'
				) as number;
				rows = rows.filter((row) => row.employee_id === employeeId);
			}
			if (text.includes('pa.target_month = ?')) {
				const target = params.find(
					(value) =>
						typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
				) as string;
				rows = rows.filter((row) => row.target_month === target);
			}
			if (text.includes('pa.applied_slip_id IS NULL')) {
				rows = rows.filter((row) => row.applied_slip_id === null);
			}
			if (text.includes('pa.applied_slip_id IS NOT NULL')) {
				rows = rows.filter((row) => row.applied_slip_id !== null);
			}
			return [
				rows.map((row) => ({
					...row,
					employee_name: EMPLOYEES[row.employee_id]?.employee_name ?? null,
					employee_code: EMPLOYEES[row.employee_id]?.employee_code ?? null,
					original_month:
						state.originals.get(row.original_slip_id)?.month ?? null,
				})),
				undefined,
			];
		}
		if (
			text.includes('FROM payroll_slips') &&
			text.includes('employee_id = ?') &&
			text.includes('month = ?')
		) {
			return [state.destinationSlip ? [state.destinationSlip] : [], undefined];
		}
		if (text.includes('FROM payroll_slips') && text.includes('WHERE id = ?')) {
			const row = state.originals.get(Number(params[0]));
			return [row ? [row] : [], undefined];
		}
		if (text.includes('FROM payroll_runs')) {
			return [state.runRow ? [state.runRow] : [], undefined];
		}
		if (text.includes('FROM employees')) {
			const row = EMPLOYEES[Number(params[0])];
			return [row ? [row] : [], undefined];
		}
		return [[], undefined];
	});

	return { state, execute };
}

interface FakeDb {
	state: {
		originals: Map<number, Record<string, unknown>>;
		store: StoredAdjustment[];
		destinationSlip: Record<string, unknown> | null;
		runRow: Record<string, unknown> | null;
		nextId: number;
		missFirstKeyLookup: boolean;
	};
	execute: ReturnType<typeof vi.fn>;
}

let db: FakeDb;

const seedPaidOriginal = () => {
	db.state.originals.set(99, {
		id: 99,
		employee_id: 7,
		month: '2026-07-01',
		payment_status: 'paid',
	});
};

const post = (body: Record<string, unknown>) =>
	POST(
		new Request('http://localhost/api/payroll/adjustments', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})
	);

const validBody = (overrides: Record<string, unknown> = {}) => ({
	original_slip_id: 99,
	target_month: '2026-08-01',
	amount: 1000,
	reason: 'July overtime missed',
	idempotency_key: 'payroll-adjustment-key-1',
	...overrides,
});

beforeEach(() => {
	vi.resetAllMocks();
	db = fakeDb();
	mocks.mockDbConnect.mockResolvedValue({
		execute: db.execute,
		release: vi.fn(),
	});
	seedPaidOriginal();
});

describe('POST /api/payroll/adjustments (#515)', () => {
	it('denies a caller without payroll:create', async () => {
		grant('payroll:read');

		const res = await post(validBody());

		expect(res.status).toBe(403);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
		expect(db.state.store).toEqual([]);
	});

	it('records a positive traced adjustment against the later open month', async () => {
		grant('payroll:create');

		const res = await post(validBody({ reason: '  July overtime missed  ' }));
		const body = await res.json();

		expect(res.status).toBe(201);
		expect(body.success).toBe(true);
		expect(body.data).toMatchObject({
			original_slip_id: 99,
			employee_id: 7,
			target_month: '2026-08-01',
			amount: 1000,
			reason: 'July overtime missed',
			created_by: 9,
			applied_slip_id: null,
		});
		expect(body.data.destination).toMatchObject({ status: 'available' });
		expect(db.state.store).toHaveLength(1);
	});

	it('records a negative adjustment of the opposite sign', async () => {
		grant('payroll:create');

		const res = await post(
			validBody({ amount: -500, reason: 'Loan recovered twice' })
		);
		const body = await res.json();

		expect(res.status).toBe(201);
		expect(body.data.amount).toBe(-500);
		expect(db.state.store[0].amount).toBe(-500);
	});

	it('replays the same idempotency key to the original row without duplicating', async () => {
		grant('payroll:create');

		const first = await post(validBody());
		const firstBody = await first.json();
		const second = await post(validBody());
		const secondBody = await second.json();

		expect(first.status).toBe(201);
		expect(second.status).toBe(200);
		expect(secondBody.replayed).toBe(true);
		expect(secondBody.data.id).toBe(firstBody.data.id);
		expect(db.state.store).toHaveLength(1);
	});

	it('reuses no key for a different payload: a conflicting replay is refused', async () => {
		grant('payroll:create');
		await post(validBody());

		const res = await post(validBody({ amount: 2000 }));
		const body = await res.json();

		expect(res.status).toBe(409);
		expect(body.code).toBe('payroll_adjustment_key_conflict');
		expect(db.state.store).toHaveLength(1);
	});

	it('returns the winning row when a concurrent duplicate loses the insert race', async () => {
		grant('payroll:create');
		// The winner's row already exists; this caller's pre-check misses it
		// (the race) and its insert hits the unique key.
		db.state.store.push({
			id: 41,
			original_slip_id: 99,
			employee_id: 7,
			target_month: '2026-08-01',
			amount: 1000,
			reason: 'July overtime missed',
			created_by: 9,
			idempotency_key: 'payroll-adjustment-key-1',
			applied_slip_id: null,
			applied_at: null,
		});
		db.state.missFirstKeyLookup = true;

		const res = await post(validBody());
		const body = await res.json();

		expect(res.status).toBe(200);
		expect(body.replayed).toBe(true);
		expect(body.data.id).toBe(41);
		expect(db.state.store).toHaveLength(1);
	});

	it('refuses a zero amount and a missing reason before writing anything', async () => {
		grant('payroll:create');

		const zero = await post(validBody({ amount: 0 }));
		expect(zero.status).toBe(422);
		expect((await zero.json()).code).toBe('payroll_adjustment_amount_invalid');

		const noReason = await post(validBody({ reason: '   ' }));
		expect(noReason.status).toBe(422);
		expect((await noReason.json()).code).toBe(
			'payroll_adjustment_reason_missing'
		);
		expect(db.state.store).toEqual([]);
	});

	it('requires the original slip to exist and be paid, for the same employee', async () => {
		grant('payroll:create');

		const missing = await post(
			validBody({ original_slip_id: 12345, idempotency_key: 'k-missing' })
		);
		expect(missing.status).toBe(404);
		expect((await missing.json()).code).toBe(
			'payroll_adjustment_original_not_found'
		);

		db.state.originals.set(99, {
			id: 99,
			employee_id: 7,
			month: '2026-07-01',
			payment_status: 'pending',
		});
		const unpaid = await post(validBody({ idempotency_key: 'k-unpaid' }));
		expect(unpaid.status).toBe(422);
		expect((await unpaid.json()).code).toBe(
			'payroll_adjustment_original_unpaid'
		);

		seedPaidOriginal();
		const mismatch = await post(
			validBody({ employee_id: 8, idempotency_key: 'k-mismatch' })
		);
		expect(mismatch.status).toBe(422);
		expect((await mismatch.json()).code).toBe(
			'payroll_adjustment_employee_mismatch'
		);
		expect(db.state.store).toEqual([]);
	});

	it('requires a later target month than the original paid slip', async () => {
		grant('payroll:create');

		const sameMonth = await post(validBody({ target_month: '2026-07-01' }));
		expect(sameMonth.status).toBe(422);
		expect((await sameMonth.json()).code).toBe(
			'payroll_adjustment_target_not_later'
		);

		const earlier = await post(validBody({ target_month: '2026-06' }));
		expect(earlier.status).toBe(422);
		expect((await earlier.json()).code).toBe(
			'payroll_adjustment_target_not_later'
		);
		expect(db.state.store).toEqual([]);
	});

	it('surfaces a departed employee destination instead of dropping the correction', async () => {
		grant('payroll:create');
		EMPLOYEES[7] = {
			...EMPLOYEES[7],
			exit_date: '2026-07-15',
		};
		try {
			const res = await post(validBody());
			const body = await res.json();

			expect(res.status).toBe(201);
			expect(body.data.destination).toMatchObject({
				status: 'unavailable',
				code: 'employee_departed',
			});
			// The trace is kept for HR resolution, never silently dropped.
			expect(db.state.store).toHaveLength(1);
		} finally {
			EMPLOYEES[7] = { ...EMPLOYEES[7], exit_date: null };
		}
	});

	it('surfaces locked and already-paid destinations as unavailable', async () => {
		grant('payroll:create');
		db.state.runRow = { status: 'finalized' };

		const locked = await post(validBody());
		const lockedBody = await locked.json();
		expect(locked.status).toBe(201);
		expect(lockedBody.data.destination).toMatchObject({
			status: 'unavailable',
			code: 'target_month_locked',
		});

		db.state.runRow = { status: 'draft' };
		db.state.destinationSlip = { id: 55, payment_status: 'paid' };
		const paid = await post(
			validBody({ idempotency_key: 'payroll-adjustment-key-2' })
		);
		const paidBody = await paid.json();
		expect(paidBody.data.destination).toMatchObject({
			status: 'unavailable',
			code: 'destination_paid',
		});
	});
});

describe('GET /api/payroll/adjustments (#515)', () => {
	it('denies a caller without payroll:read', async () => {
		grant('payroll:create');

		const res = await GET(
			new Request('http://localhost/api/payroll/adjustments')
		);

		expect(res.status).toBe(403);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('lists traced adjustments with employee, original month and destination', async () => {
		grant('payroll:read', 'payroll:create');
		await post(validBody());
		db.state.store.push({
			id: 42,
			original_slip_id: 99,
			employee_id: 8,
			target_month: '2026-08-01',
			amount: -250,
			reason: 'Advance recovered twice',
			created_by: 9,
			idempotency_key: 'payroll-adjustment-key-9',
			applied_slip_id: 77,
			applied_at: '2026-08-02 10:00:00',
		});

		const all = await GET(
			new Request('http://localhost/api/payroll/adjustments')
		);
		const allBody = await all.json();
		expect(all.status).toBe(200);
		expect(allBody.data).toHaveLength(2);
		expect(allBody.data[0]).toMatchObject({
			employee_id: 7,
			employee_name: 'Asha Rao',
			original_month: '2026-07-01',
			destination: { status: 'available' },
		});

		const hers = await GET(
			new Request('http://localhost/api/payroll/adjustments?employee_id=7')
		);
		const hersBody = await hers.json();
		expect(hersBody.data).toHaveLength(1);
		expect(hersBody.data[0].employee_id).toBe(7);

		const pending = await GET(
			new Request('http://localhost/api/payroll/adjustments?status=pending')
		);
		const pendingBody = await pending.json();
		expect(pendingBody.data).toHaveLength(1);
		expect(pendingBody.data[0].applied_slip_id).toBeNull();
	});
});
