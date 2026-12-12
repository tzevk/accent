import type { PoolConnection } from 'mysql2/promise';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PayrollAgreementError, runPayrollAgreementCommand } from './index';

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));

const connection = {
	query: (query: unknown, values?: unknown) => mocks.execute(query, values),
	execute: (sql: unknown, values?: unknown) => mocks.execute(sql, values),
} as unknown as PoolConnection;

/**
 * Focused proof for the review range guard (`assertRangeUnused`) on a mocked
 * connection. The fake answers the Employee lock, the uncopied-profile read,
 * and the stored-agreement read with empty/reviewable state; only the
 * payroll-use query varies per scenario, exactly as the SQL predicates
 * (unknown month, or payroll_agreements source in range) would decide on a
 * real database.
 */
function mockDb(useRows: Array<{ id: number }>) {
	mocks.execute.mockImplementation(async (query: unknown, values?: unknown) => {
		const text =
			`${JSON.stringify(query ?? '')} ${JSON.stringify(values ?? [])}`.toLowerCase();
		if (text.includes('from employee_salary_payroll_use')) {
			return [useRows];
		}
		if (text.includes('insert into `payroll_agreements`')) {
			return [{ affectedRows: 1, insertId: 1 }];
		}
		if (text.includes('from `payroll_agreements`')) {
			return [[]];
		}
		if (text.includes('left join payroll_agreements')) {
			return [[]];
		}
		if (text.includes('from employees')) {
			return [[{ id: 1, employment_start: null }]];
		}
		return [[]];
	});
}

const reviewCommand = {
	operation: 'review' as const,
	employeeId: 1,
	target: null,
	effectiveFrom: '2027-01-01',
	effectiveTo: '2027-02-28',
	terms: {
		payBasis: 'monthly' as const,
		payStream: 'payroll' as const,
		components: [
			{
				code: 'basic',
				kind: 'earning' as const,
				amount: '1000.00',
				proration: 'fixed' as const,
			},
		],
	},
};

function useQueryText(): string {
	return (
		mocks.execute.mock.calls
			.map((call) => JSON.stringify(call).toLowerCase())
			.find((text) => text.includes('from employee_salary_payroll_use')) ?? ''
	);
}

beforeEach(() => {
	mocks.execute.mockReset();
});

async function expectRangeBlocked() {
	const error: unknown = await runPayrollAgreementCommand(
		connection,
		reviewCommand,
		9
	).catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(PayrollAgreementError);
	expect((error as PayrollAgreementError).status).toBe(409);
}

describe('payroll agreement review range protection (#501)', () => {
	it('blocks reviewing a range with dated payroll_agreements payroll use in it', async () => {
		mockDb([{ id: 5 }]);

		await expectRangeBlocked();
		const text = useQueryText();
		expect(text).toContain('payroll_agreements');
		expect(text).toContain('2027-01-01');
		expect(text).toContain('2027-02-28');
	});

	it('blocks reviewing any range when payroll use has an unknown month', async () => {
		mockDb([{ id: 6 }]);

		await expectRangeBlocked();
		expect(useQueryText()).toContain('month is null');
	});

	it('allows reviewing a range when payroll use is out of range', async () => {
		mockDb([]);

		await expect(
			runPayrollAgreementCommand(connection, reviewCommand, 9)
		).resolves.toEqual({ operation: 'review' });
	});
});
