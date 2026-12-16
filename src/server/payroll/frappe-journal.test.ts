import { describe, expect, it } from 'vitest';

import {
	buildFrappePayrollAccrualJournals,
	buildFrappePayrollPaymentJournals,
	cancelFrappePayrollJournals,
	FrappeJournalError,
	persistFrappePayrollJournals,
	readFrappePayrollJournals,
	type FrappeJournalAccountMapping,
	type FrappeJournalDto,
	type FrappeJournalSlipInput,
} from './frappe-journal';

/**
 * Worked examples restate Frappe HRMS 5853ecb accrual/bank-entry arithmetic
 * on frozen Accent snapshots: component accounts debit/credit by account,
 * employer contributions in their own journal (expense vs liability), and
 * the bank entry at the unrounded component net.
 */

const snapshotA = (overrides: Record<string, unknown> = {}) => ({
	version: 1,
	grossPay: 50000,
	roundedTotal: 47362,
	earnings: [
		{ name: 'Basic', amount: 15000 },
		{ name: 'House Rent Allowance', amount: 35000 },
	],
	deductions: [
		{ name: 'Provident Fund', amount: 1800 },
		{ name: 'Voluntary Provident Fund', amount: 500 },
		{ name: 'Employee State Insurance', amount: 112.5 },
		{ name: 'Professional Tax', amount: 200 },
		{ name: 'Labour Welfare Fund', amount: 25 },
	],
	employerContributions: [
		{ name: 'Employer Provident Fund', amount: 550 },
		{ name: 'Employer Pension Scheme', amount: 1250 },
		{ name: 'Employer State Insurance', amount: 487.5 },
	],
	...overrides,
});

const snapshotB = (overrides: Record<string, unknown> = {}) => ({
	version: 1,
	grossPay: 30000,
	roundedTotal: 26400,
	earnings: [{ name: 'Basic', amount: 30000 }],
	deductions: [{ name: 'Provident Fund', amount: 3600 }],
	employerContributions: [
		{ name: 'Employer Provident Fund', amount: 1800 },
		{ name: 'Employer Pension Scheme', amount: 1000 },
	],
	...overrides,
});

const ACCOUNTS: FrappeJournalAccountMapping = {
	earnings: {
		Basic: 'Salaries - Basic',
		'House Rent Allowance': 'Salaries - HRA',
	},
	deductions: {
		'Provident Fund': 'PF Payable',
		'Voluntary Provident Fund': 'PF Payable',
		'Employee State Insurance': 'ESI Payable',
		'Professional Tax': 'Professional Tax Payable',
		'Labour Welfare Fund': 'LWF Payable',
	},
	employerContributions: {
		'Employer Provident Fund': {
			expenseAccount: 'Employer PF Expense',
			liabilityAccount: 'PF Payable',
		},
		'Employer Pension Scheme': {
			expenseAccount: 'Employer PF Expense',
			liabilityAccount: 'PF Payable',
		},
		'Employer State Insurance': {
			expenseAccount: 'Employer ESI Expense',
			liabilityAccount: 'ESI Payable',
		},
	},
	payrollPayableAccount: 'Payroll Payable',
	bankAccount: 'Salary Bank Account',
};

const slipsAB: FrappeJournalSlipInput[] = [
	{ slipId: 11, employeeId: 7, employeeCode: 'ACC001', snapshot: snapshotA() },
	{ slipId: 12, employeeId: 8, employeeCode: 'ACC002', snapshot: snapshotB() },
];

const lineOf = (dto: FrappeJournalDto, role: string, account: string) =>
	dto.lines.find((l) => l.role === role && l.account === account);

const thrown = (fn: () => unknown): FrappeJournalError => {
	try {
		fn();
	} catch (error) {
		return error as FrappeJournalError;
	}
	throw new Error('expected the call to throw');
};

describe('buildFrappePayrollAccrualJournals', () => {
	it('posts earnings debit, deductions credit and the payable credit, balanced', () => {
		const { accrual, employerContribution } = buildFrappePayrollAccrualJournals(
			{
				month: '2026-10',
				slips: slipsAB,
				accounts: ACCOUNTS,
				postingDate: '2026-10-31',
			}
		);

		expect(accrual).toMatchObject({
			reference: 'ACCENT-PAYROLL-ACCRUAL-2026-10',
			kind: 'accrual',
			month: '2026-10-01',
			postingDate: '2026-10-31',
			paymentDate: null,
			totalDebit: 80000,
			totalCredit: 80000,
			slipCount: 2,
			totals: {
				earnings: 80000,
				deductions: 6237.5,
				employerContributions: 5087.5,
				netPayable: 73762.5,
			},
		});
		// PF + VPF deductions and both slips aggregate into one PF Payable line.
		expect(lineOf(accrual!, 'deduction', 'PF Payable')?.amount).toBe(5900);
		expect(lineOf(accrual!, 'earning', 'Salaries - Basic')?.amount).toBe(45000);
		expect(lineOf(accrual!, 'payroll_payable', 'Payroll Payable')?.amount).toBe(
			73762.5
		);
		expect(
			lineOf(accrual!, 'payroll_payable', 'Payroll Payable')?.breakdown
		).toEqual([
			{ slipId: 11, employeeId: 7, component: null, amount: 47362.5 },
			{ slipId: 12, employeeId: 8, component: null, amount: 26400 },
		]);
		// The slip's rounded total is evidence only; the journal stays unrounded.
		expect(accrual!.slipAmounts).toEqual([
			{ slipId: 11, employeeId: 7, netPayable: 47362.5, roundedTotal: 47362 },
			{ slipId: 12, employeeId: 8, netPayable: 26400, roundedTotal: 26400 },
		]);

		expect(employerContribution).toMatchObject({
			reference: 'ACCENT-PAYROLL-EMPLOYER-2026-10',
			totalDebit: 5087.5,
			totalCredit: 5087.5,
		});
		// EPF and EPS share one expense account and one liability account.
		expect(
			lineOf(employerContribution!, 'employer_expense', 'Employer PF Expense')
				?.amount
		).toBe(4600);
		expect(
			lineOf(employerContribution!, 'employer_liability', 'PF Payable')?.amount
		).toBe(4600);
		expect(
			lineOf(employerContribution!, 'employer_expense', 'Employer ESI Expense')
				?.amount
		).toBe(487.5);
	});

	it('is deterministic: identical inputs hash identically, changed amounts rehash', () => {
		const input = {
			month: '2026-10',
			slips: slipsAB,
			accounts: ACCOUNTS,
			postingDate: '2026-10-31',
		};
		const first = buildFrappePayrollAccrualJournals(input).accrual!;
		const second = buildFrappePayrollAccrualJournals(input).accrual!;
		expect(second.payloadHash).toBe(first.payloadHash);
		expect(first.payloadHash).toMatch(/^[0-9a-f]{64}$/);

		const changed = buildFrappePayrollAccrualJournals({
			...input,
			slips: [
				{ ...slipsAB[0], snapshot: snapshotA({ grossPay: 50001 }) },
				slipsAB[1],
			],
		}).accrual!;
		// grossPay alone is not journalled, so it must not move the hash…
		expect(changed.payloadHash).toBe(first.payloadHash);
		const changedAmount = buildFrappePayrollAccrualJournals({
			...input,
			slips: [
				{
					...slipsAB[0],
					snapshot: snapshotA({
						earnings: [
							{ name: 'Basic', amount: 15001 },
							{ name: 'House Rent Allowance', amount: 35000 },
						],
					}),
				},
				slipsAB[1],
			],
		}).accrual!;
		expect(changedAmount.payloadHash).not.toBe(first.payloadHash);
	});

	it('refuses a missing component account, naming slip and component', () => {
		const accounts: FrappeJournalAccountMapping = {
			...ACCOUNTS,
			deductions: { ...ACCOUNTS.deductions },
		};
		delete accounts.deductions['Professional Tax'];
		const error = thrown(() =>
			buildFrappePayrollAccrualJournals({
				month: '2026-10',
				slips: [slipsAB[0]],
				accounts,
				postingDate: '2026-10-31',
			})
		);
		expect(error.code).toBe('missing_account');
		expect(error.status).toBe(422);
		expect(error.issues.join(' ')).toContain('Professional Tax');
		expect(error.issues.join(' ')).toContain('slip 11');
	});

	it('refuses an employer contribution without both expense and liability accounts', () => {
		const accounts: FrappeJournalAccountMapping = {
			...ACCOUNTS,
			employerContributions: {
				...ACCOUNTS.employerContributions,
				'Employer State Insurance': {
					expenseAccount: 'Employer ESI Expense',
					liabilityAccount: '',
				},
			},
		};
		const error = thrown(() =>
			buildFrappePayrollAccrualJournals({
				month: '2026-10',
				slips: [slipsAB[0]],
				accounts,
				postingDate: '2026-10-31',
			})
		);
		expect(error.code).toBe('missing_account');
		expect(error.issues.join(' ')).toContain('Employer State Insurance');
	});

	it('applies the Frappe inclusion predicate and skips zero rows without demanding accounts', () => {
		const snapshot = snapshotA({
			earnings: [
				{ name: 'Basic', amount: 15000 },
				{ name: 'House Rent Allowance', amount: 35000 },
				// Excluded from the total and from accounts: never posts.
				{
					name: 'Statistical Bonus',
					amount: 9999,
					excludeFromTotal: true,
					excludeFromAccounts: true,
				},
				// Excluded from the total but explicitly in accounts: posts (sibling predicate).
				{
					name: 'Arrear',
					amount: 1000,
					excludeFromTotal: true,
					excludeFromAccounts: false,
				},
				{ name: 'Unmapped Zero', amount: 0 },
			],
		});
		const { accrual } = buildFrappePayrollAccrualJournals({
			month: '2026-10',
			slips: [{ ...slipsAB[0], snapshot }],
			accounts: {
				...ACCOUNTS,
				earnings: { ...ACCOUNTS.earnings, Arrear: 'Salaries - Arrears' },
			},
			postingDate: '2026-10-31',
		});
		expect(lineOf(accrual!, 'earning', 'Salaries - Arrears')?.amount).toBe(
			1000
		);
		expect(accrual!.totals.netPayable).toBe(48362.5);
		expect(accrual!.excludedComponents).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					component: 'Statistical Bonus',
					reason: 'excluded_from_journal',
				}),
				expect.objectContaining({
					component: 'Unmapped Zero',
					reason: 'zero_amount',
				}),
			])
		);
	});

	it('posts negative correction rows on the flipped side, keeping signed breakdowns', () => {
		const snapshot = snapshotB({
			earnings: [
				{ name: 'Basic', amount: 30000 },
				{ name: 'Basic', amount: -500 },
			],
			deductions: [
				{ name: 'Provident Fund', amount: 3600 },
				{ name: 'Provident Fund', amount: -100 },
			],
		});
		const { accrual } = buildFrappePayrollAccrualJournals({
			month: '2026-10',
			slips: [{ slipId: 21, employeeId: 9, snapshot }],
			accounts: ACCOUNTS,
			postingDate: '2026-10-31',
		});
		expect(accrual!.totalDebit).toBe(30100);
		expect(accrual!.totalCredit).toBe(30100);
		const flippedEarning = accrual!.lines.find(
			(l) => l.role === 'earning' && l.side === 'credit'
		);
		expect(flippedEarning).toMatchObject({
			account: 'Salaries - Basic',
			amount: 500,
		});
		expect(flippedEarning!.breakdown).toEqual([
			{ slipId: 21, employeeId: 9, component: 'Basic', amount: -500 },
		]);
		const flippedDeduction = accrual!.lines.find(
			(l) => l.role === 'deduction' && l.side === 'debit'
		);
		expect(flippedDeduction).toMatchObject({
			account: 'PF Payable',
			amount: 100,
		});
		expect(accrual!.totals.netPayable).toBe(26000);
	});

	it('refuses a slip whose included deductions exceed its earnings', () => {
		const error = thrown(() =>
			buildFrappePayrollAccrualJournals({
				month: '2026-10',
				slips: [
					{
						slipId: 31,
						employeeId: 10,
						snapshot: snapshotB({
							deductions: [{ name: 'Provident Fund', amount: 31000 }],
						}),
					},
				],
				accounts: ACCOUNTS,
				postingDate: '2026-10-31',
			})
		);
		expect(error.code).toBe('invalid_snapshot');
	});

	it('credits a Loan deduction to its mapped recovery account, never twice', () => {
		const snapshot = snapshotB({
			deductions: [
				{ name: 'Provident Fund', amount: 3600 },
				{ name: 'Loan', amount: 2000 },
			],
		});
		const { accrual } = buildFrappePayrollAccrualJournals({
			month: '2026-10',
			slips: [{ slipId: 41, employeeId: 11, snapshot }],
			accounts: {
				...ACCOUNTS,
				deductions: {
					...ACCOUNTS.deductions,
					Loan: 'Employee Loans Receivable',
				},
			},
			postingDate: '2026-10-31',
		});
		expect(
			lineOf(accrual!, 'deduction', 'Employee Loans Receivable')?.amount
		).toBe(2000);
		// Payable is earnings minus ALL included deductions, loan included once.
		expect(accrual!.totals.netPayable).toBe(24400);
		expect(accrual!.totalDebit).toBe(accrual!.totalCredit);
	});

	it('rejects duplicate slips, bad versions and unparseable snapshots', () => {
		expect(
			thrown(() =>
				buildFrappePayrollAccrualJournals({
					month: '2026-10',
					slips: [slipsAB[0], slipsAB[0]],
					accounts: ACCOUNTS,
					postingDate: '2026-10-31',
				})
			).code
		).toBe('invalid_input');

		expect(
			thrown(() =>
				buildFrappePayrollAccrualJournals({
					month: '2026-10',
					slips: [{ ...slipsAB[0], snapshot: snapshotA({ version: 2 }) }],
					accounts: ACCOUNTS,
					postingDate: '2026-10-31',
				})
			).code
		).toBe('invalid_snapshot');

		expect(
			thrown(() =>
				buildFrappePayrollAccrualJournals({
					month: '2026-10',
					slips: [{ ...slipsAB[0], snapshot: '{not json' }],
					accounts: ACCOUNTS,
					postingDate: '2026-10-31',
				})
			).code
		).toBe('invalid_snapshot');
	});

	it('accepts the driver JSON-string snapshot form', () => {
		const { accrual } = buildFrappePayrollAccrualJournals({
			month: '2026-10-01',
			slips: [{ ...slipsAB[1], snapshot: JSON.stringify(snapshotB()) }],
			accounts: ACCOUNTS,
			postingDate: '2026-10-31',
		});
		expect(accrual).toMatchObject({
			reference: 'ACCENT-PAYROLL-ACCRUAL-2026-10',
			slipCount: 1,
		});
	});
});

describe('buildFrappePayrollPaymentJournals', () => {
	it('pays the unrounded net per payment date and reports unpaid slips', () => {
		const slips: FrappeJournalSlipInput[] = [
			{ ...slipsAB[0], paymentDate: '2026-11-05' },
			{ ...slipsAB[1], paymentDate: '2026-11-05' },
			{
				slipId: 13,
				employeeId: 12,
				snapshot: snapshotB(),
				paymentDate: '2026-11-06',
			},
			{ slipId: 14, employeeId: 13, snapshot: snapshotB() },
		];
		const { journals, unpaidSlipIds } = buildFrappePayrollPaymentJournals({
			month: '2026-10',
			slips,
			accounts: ACCOUNTS,
		});
		expect(unpaidSlipIds).toEqual([14]);
		expect(journals).toHaveLength(2);
		expect(journals[0]).toMatchObject({
			reference: 'ACCENT-PAYROLL-PAYMENT-2026-10-2026-11-05',
			postingDate: '2026-11-05',
			paymentDate: '2026-11-05',
			totalDebit: 73762.5,
			totalCredit: 73762.5,
		});
		// Unrounded: slip 11's roundedTotal is 47362 but 47362.50 is journalled.
		expect(lineOf(journals[0], 'bank', 'Salary Bank Account')?.amount).toBe(
			73762.5
		);
		expect(
			lineOf(journals[0], 'payroll_payable', 'Payroll Payable')?.amount
		).toBe(73762.5);
		expect(journals[1]).toMatchObject({
			reference: 'ACCENT-PAYROLL-PAYMENT-2026-10-2026-11-06',
			totalDebit: 26400,
		});
	});

	it('refuses payment without payable and bank accounts', () => {
		const error = thrown(() =>
			buildFrappePayrollPaymentJournals({
				month: '2026-10',
				slips: [{ ...slipsAB[1], paymentDate: '2026-11-05' }],
				accounts: { ...ACCOUNTS, bankAccount: '' },
			})
		);
		expect(error.code).toBe('missing_account');
		expect(error.issues.join(' ')).toContain('bank');
	});

	it('books nothing for a zero-net paid slip group', () => {
		const { journals, unpaidSlipIds } = buildFrappePayrollPaymentJournals({
			month: '2026-10',
			slips: [
				{
					slipId: 51,
					employeeId: 14,
					paymentDate: '2026-11-05',
					snapshot: snapshotB({
						earnings: [{ name: 'Basic', amount: 3600 }],
						deductions: [{ name: 'Provident Fund', amount: 3600 }],
					}),
				},
			],
			accounts: ACCOUNTS,
		});
		expect(journals).toEqual([]);
		expect(unpaidSlipIds).toEqual([]);
	});
});

// ── Persistence with a fake connection ──────────────────────────────

interface StoredRow {
	id: number;
	reference: string;
	kind: string;
	month: string;
	posting_date: string;
	payment_date: string | null;
	status: string;
	revision: number;
	payload_hash: string;
	payload: string;
	total_debit: number;
	total_credit: number;
	slip_count: number;
	created_by: number | null;
	created_at: string;
}

function makeFakeDb(exists = true) {
	const rows: StoredRow[] = [];
	let nextId = 1;
	return {
		rows,
		execute: async (sql: string, params: unknown[] = []) => {
			if (!exists) {
				throw Object.assign(new Error('no such table'), {
					code: 'ER_NO_SUCH_TABLE',
				});
			}
			if (sql.includes('SELECT') && sql.includes('slip_count')) {
				const filtered = rows
					.filter((r) => r.month === params[0])
					.filter((r) => params.length < 2 || r.status === params[1])
					.sort((a, b) => a.revision - b.revision);
				return [filtered, []];
			}
			if (sql.includes('SELECT') && sql.includes('frappe_payroll_journals')) {
				const filtered = rows.filter(
					(r) =>
						r.reference === params[0] ||
						r.reference.startsWith(`${params[0]}-R`)
				);
				return [
					filtered.map((r) => ({
						id: r.id,
						reference: r.reference,
						revision: r.revision,
						status: r.status,
						payload_hash: r.payload_hash,
					})),
					[],
				];
			}
			if (sql.includes('INSERT INTO frappe_payroll_journals')) {
				const row: StoredRow = {
					id: nextId++,
					reference: String(params[0]),
					kind: String(params[1]),
					month: String(params[2]),
					posting_date: String(params[3]),
					payment_date: params[4] ? String(params[4]) : null,
					payload_hash: String(params[5]),
					payload: String(params[6]),
					total_debit: Number(params[7]),
					total_credit: Number(params[8]),
					slip_count: Number(params[9]),
					status: 'posted',
					revision: Number(params[10]),
					created_by: params[11] ? Number(params[11]) : null,
					created_at: '2026-11-01 10:00:00',
				};
				rows.push(row);
				return [{ insertId: row.id, affectedRows: 1 }, []];
			}
			if (sql.includes('UPDATE frappe_payroll_journals')) {
				let affected = 0;
				for (const row of rows) {
					if (row.month === params[0] && row.status === 'posted') {
						row.status = 'cancelled';
						affected += 1;
					}
				}
				return [{ affectedRows: affected }, []];
			}
			return [[], []];
		},
	};
}

const accrualFor = (slips: FrappeJournalSlipInput[]) =>
	buildFrappePayrollAccrualJournals({
		month: '2026-10',
		slips,
		accounts: ACCOUNTS,
		postingDate: '2026-10-31',
	}).accrual!;

describe('persistFrappePayrollJournals', () => {
	it('inserts once and returns the existing row on identical regeneration', async () => {
		const db = makeFakeDb();
		const journal = accrualFor(slipsAB);
		const first = await persistFrappePayrollJournals(db, [journal], 9);
		expect(first).toEqual([
			{
				id: 1,
				reference: 'ACCENT-PAYROLL-ACCRUAL-2026-10',
				kind: 'accrual',
				revision: 1,
				existing: false,
			},
		]);
		const second = await persistFrappePayrollJournals(db, [journal], 9);
		expect(second[0]).toMatchObject({ id: 1, revision: 1, existing: true });
		expect(db.rows).toHaveLength(1);
	});

	it('refuses different contents against a posted journal with 409', async () => {
		const db = makeFakeDb();
		await persistFrappePayrollJournals(db, [accrualFor(slipsAB)], 9);
		const altered = accrualFor([slipsAB[1]]);
		await expect(
			persistFrappePayrollJournals(db, [altered], 9)
		).rejects.toMatchObject({ code: 'journal_conflict', status: 409 });
		expect(db.rows).toHaveLength(1);
	});

	it('allocates a -R2 revision after cancellation and preserves the void row', async () => {
		const db = makeFakeDb();
		await persistFrappePayrollJournals(db, [accrualFor(slipsAB)], 9);
		expect(await cancelFrappePayrollJournals(db, '2026-10')).toBe(1);
		expect(db.rows[0].status).toBe('cancelled');

		const altered = accrualFor([slipsAB[1]]);
		const persisted = await persistFrappePayrollJournals(db, [altered], 9);
		expect(persisted[0]).toMatchObject({
			reference: 'ACCENT-PAYROLL-ACCRUAL-2026-10-R2',
			revision: 2,
			existing: false,
		});
		expect(db.rows).toHaveLength(2);
		expect(db.rows[0]).toMatchObject({
			reference: 'ACCENT-PAYROLL-ACCRUAL-2026-10',
			status: 'cancelled',
			revision: 1,
		});

		// Regenerating the R2 contents is idempotent against R2 itself.
		const again = await persistFrappePayrollJournals(db, [altered], 9);
		expect(again[0]).toMatchObject({ revision: 2, existing: true });
		expect(db.rows).toHaveLength(2);
	});

	it('reads posted evidence by default and cancelled evidence on request', async () => {
		const db = makeFakeDb();
		await persistFrappePayrollJournals(db, [accrualFor(slipsAB)], 9);
		await cancelFrappePayrollJournals(db, '2026-10');
		await persistFrappePayrollJournals(db, [accrualFor([slipsAB[1]])], 9);

		const posted = await readFrappePayrollJournals(db, '2026-10');
		expect(posted.map((j) => j.reference)).toEqual([
			'ACCENT-PAYROLL-ACCRUAL-2026-10-R2',
		]);
		expect(posted[0]).toMatchObject({
			status: 'posted',
			revision: 2,
			slipCount: 1,
		});
		expect(posted[0].payload?.reference).toBe(
			'ACCENT-PAYROLL-ACCRUAL-2026-10-R2'
		);

		const all = await readFrappePayrollJournals(db, '2026-10', {
			status: 'all',
		});
		expect(all.map((j) => j.status)).toEqual(['cancelled', 'posted']);
	});

	it('surfaces a missing evidence table as journal_store_unavailable', async () => {
		const db = makeFakeDb(false);
		await expect(
			persistFrappePayrollJournals(db, [accrualFor(slipsAB)], 9)
		).rejects.toMatchObject({ code: 'journal_store_unavailable', status: 503 });
	});
});
