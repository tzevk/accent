import type { PoolConnection } from 'mysql2/promise';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hashEvidence, hoursFromEvidence } from './evidence';
import { readSubmittedTimesheet } from './submissions';

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));

const connection = {
	query: (query: unknown, values?: unknown) =>
		typeof query === 'string'
			? Promise.resolve()
			: mocks.execute(query, values),
} as unknown as PoolConnection;

const KEY = { employeeId: 42, month: '2024-07' };

function storedRow(payableHours: string) {
	const evidence = {
		employee_id: 42,
		month: '2024-07',
		work_periods: [],
		legacy_entries: [],
	};
	const payload = JSON.stringify(evidence);
	if (hoursFromEvidence(evidence) !== payableHours) {
		throw new Error('fixture hours do not match the stored evidence');
	}
	return {
		id: '11111111-1111-4111-8111-111111111111',
		version: 1,
		payable_hours: payableHours,
		submitted_at_ms: 1_700_000_000_000,
		revision: hashEvidence(payload),
		evidence: payload,
	};
}

describe('readSubmittedTimesheet — the payroll calculator seam', () => {
	beforeEach(() => {
		mocks.execute.mockReset();
	});

	it('returns an explicitly submitted zero as submitted, not missing', async () => {
		mocks.execute.mockResolvedValue([[storedRow('0.000000000')]]);

		await expect(readSubmittedTimesheet(KEY, connection)).resolves.toEqual({
			kind: 'submitted',
			submission: {
				id: '11111111-1111-4111-8111-111111111111',
				payable_hours: '0.000000000',
				revision: expect.stringMatching(/^[a-f0-9]{64}$/),
				submitted_at_ms: 1_700_000_000_000,
			},
		});
	});

	it('returns missing when no submission row exists', async () => {
		mocks.execute.mockResolvedValue([[]]);

		await expect(readSubmittedTimesheet(KEY, connection)).resolves.toEqual({
			kind: 'missing',
		});
	});

	it('returns unavailable when the read fails or stored evidence does not verify', async () => {
		mocks.execute.mockRejectedValue(new Error('connection lost'));

		await expect(readSubmittedTimesheet(KEY, connection)).resolves.toEqual({
			kind: 'unavailable',
		});

		const tampered = storedRow('0.000000000');
		mocks.execute.mockReset();
		mocks.execute.mockResolvedValue([
			[{ ...tampered, payable_hours: '9.000000000' }],
		]);
		await expect(readSubmittedTimesheet(KEY, connection)).resolves.toEqual({
			kind: 'unavailable',
		});
	});
});
