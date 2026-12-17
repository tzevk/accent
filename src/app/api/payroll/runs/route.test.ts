import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantFor } from '../test-perms';
import type * as PayrollRunRosterModule from '@/lib/payroll-run-roster';

const mocks = vi.hoisted(() => ({
	mockDbConnect: vi.fn(),
	mockEnsurePermission: vi.fn(),
	mockExecute: vi.fn(),
	mockLoadPayrollRunRoster: vi.fn(),
	mockLoadFrozenPayrollRunRoster: vi.fn(),
	mockLoadStalePayrollEmployees: vi.fn(),
	mockLoadPayrollDraftCalculation: vi.fn(),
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
// Readiness compares saved drafts against current terms/time through the
// shared stale loader (issue #510); stubbed here so this suite pins the
// readiness contract, not the comparison itself.
vi.mock('@/server/payroll-drafts', () => ({
	loadStalePayrollEmployees: mocks.mockLoadStalePayrollEmployees,
	loadPayrollDraftCalculation: mocks.mockLoadPayrollDraftCalculation,
}));
vi.mock('@/lib/payroll-run-roster', async () => {
	const actual = await vi.importActual<typeof PayrollRunRosterModule>(
		'@/lib/payroll-run-roster'
	);
	return {
		...actual,
		loadPayrollRunRoster: mocks.mockLoadPayrollRunRoster,
		loadFrozenPayrollRunRoster: mocks.mockLoadFrozenPayrollRunRoster,
	};
});

const { GET } = await import('@/app/api/payroll/runs/route');

const grant = grantFor(mocks.mockEnsurePermission);

const runRequest = (month?: string) =>
	new Request(
		`http://localhost/api/payroll/runs${month ? `?month=${month}` : ''}`
	);

const DRAFT_RUN = {
	id: 7,
	month: 8,
	year: 2026,
	run_number: 1,
	status: 'draft',
};

const member = (
	employeeId: number,
	code: string,
	name: string,
	overrides: Record<string, unknown> = {}
) => ({
	employee_id: employeeId,
	employee_code: code,
	name,
	employee_type: 'Payroll',
	employment_start: '2026-01-01',
	employment_end: null,
	profile_date: '2026-08-01',
	salary_profile: {
		employer_cost: 26_000,
		pay_basis: 'monthly',
		monthly_earnings: 26_000,
	},
	profile_source: 'employee_salary_profile',
	profile_id: employeeId,
	salary_type: 'monthly',
	issue: null,
	...overrides,
});

const ELIGIBLE_MEMBERS = [
	member(11, 'EMP011', 'Asha Rao'),
	member(12, 'EMP012', 'Ravi Kumar'),
];

const monthSlips = (employeeIds: number[] = [11, 12]) =>
	employeeIds.map((employeeId, index) => ({
		id: index + 1,
		employee_id: employeeId,
		employee_code: `EMP0${employeeId}`,
		name: `Employee ${employeeId}`,
		payment_status: 'pending',
		gross: '100.00',
		total_earnings: '100.00',
		total_deductions: '0.00',
		net_pay: '100.00',
		total_employer_contributions: '0.00',
	}));

// A valid deputation stamp (#520): presence in the calculation snapshot marks
// the slip deputation whatever the confirmed hours — zero still counts.
const DEPUTATION_STAMP = {
	deployment_id: 5,
	project_id: 9,
	report_id: 21,
	report_fingerprint: 'abc123',
	confirmed_hours: 0,
	work_month: '2026-08-01',
};

const roster = (
	members: readonly unknown[] = ELIGIBLE_MEMBERS,
	excluded: readonly unknown[] = []
) => ({
	month: '2026-08-01',
	members,
	excluded,
});

const frozenRoster = (members = ELIGIBLE_MEMBERS) => ({
	run_id: 7,
	month: '2026-08-01',
	version: 1,
	frozen_at: '2026-09-01 10:00:00',
	members: members.map((m) => ({
		employee_id: m.employee_id,
		employee_code: m.employee_code,
		name: m.name,
		employment_start: m.employment_start,
		employment_end: m.employment_end,
		profile_date: m.profile_date,
		profile_source: m.profile_source,
		profile_id: m.profile_id,
		salary_type: m.salary_type,
	})),
});

interface RunsState {
	run: Record<string, unknown> | null;
	slips: unknown[];
}

let state: RunsState;

describe('payroll runs API — month status, totals and derived paid indicator (issues #242, #245)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		state = { run: null, slips: [] };
		mocks.mockDbConnect.mockResolvedValue({
			execute: mocks.mockExecute,
			release: vi.fn(),
		});
		mocks.mockExecute.mockImplementation(async (sql: string) => {
			const text = String(sql);
			if (text.includes('FROM payroll_runs')) {
				return [state.run ? [state.run] : [], undefined];
			}
			if (text.includes('FROM payroll_slips')) {
				return [state.slips, undefined];
			}
			return [[], undefined];
		});
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(roster());
		mocks.mockLoadFrozenPayrollRunRoster.mockResolvedValue(null);
		mocks.mockLoadStalePayrollEmployees.mockResolvedValue([]);
		mocks.mockLoadPayrollDraftCalculation.mockResolvedValue({
			status: 'ready',
			blockers: [],
		});
	});

	it('denies a caller without payroll:read', async () => {
		grant('employees:read');

		const res = await GET(runRequest('2026-08-01'));

		expect(res.status).toBe(403);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('rejects a request without a month', async () => {
		grant('payroll:read');

		const res = await GET(runRequest());

		expect(res.status).toBe(400);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('reports no run and an empty summary for a month never generated', async () => {
		grant('payroll:read');
		state = { run: null, slips: [] };
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(roster([]));

		const res = await GET(runRequest('2026-08-01'));

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.run).toBeNull();
		expect(body.data.summary).toEqual({
			headcount: 0,
			total_gross: 0,
			total_deductions: 0,
			total_net_pay: 0,
			unpaid_net_pay: 0,
			total_employer_contribution: 0,
			paid_slips: 0,
			is_paid: false,
			regular_payment: {
				headcount: 0,
				paid_slips: 0,
				unpaid_net_pay: 0,
				outstanding: [],
			},
		});
		expect(body.data.readiness).toMatchObject({
			basis: 'live',
			eligible_count: 0,
			slip_count: 0,
			missing_slip_count: 0,
			missing_profile_count: 0,
			ambiguous_salary_count: 0,
			unpriced_salary_count: 0,
			employment_issue_count: 0,
			unexpected_slip_count: 0,
			excluded_count: 0,
			can_finalize: false,
		});
	});

	it('reports the run as paid only once every slip of the month is paid', async () => {
		grant('payroll:read');
		state = {
			run: { ...DRAFT_RUN, status: 'finalized' },
			slips: [
				{ ...monthSlips([11])[0], payment_status: 'paid' },
				{ ...monthSlips([12])[0], payment_status: 'processed' },
			],
		};

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		// Derived from the slips on every read, so the indicator drops the moment
		// one slip leaves `paid` — the header can never disagree with them.
		expect(body.data.summary.paid_slips).toBe(1);
		expect(body.data.summary.unpaid_net_pay).toBe(100);
		expect(body.data.summary.is_paid).toBe(false);
	});

	it('reports the run as paid when all of its slips are paid', async () => {
		grant('payroll:read');
		state = {
			run: { ...DRAFT_RUN, status: 'finalized' },
			slips: [
				{ ...monthSlips([11])[0], payment_status: 'paid' },
				{ ...monthSlips([12])[0], payment_status: 'paid' },
			],
		};

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.summary.paid_slips).toBe(2);
		expect(body.data.summary.unpaid_net_pay).toBe(0);
		expect(body.data.summary.is_paid).toBe(true);
	});

	it('splits regular payment from deputation slips while whole-run figures stay whole-run (#520)', async () => {
		grant('payroll:read');
		state = {
			run: { ...DRAFT_RUN, status: 'finalized' },
			slips: [
				{ ...monthSlips([11])[0], id: 1, payment_status: 'pending' },
				{ ...monthSlips([12])[0], id: 2, payment_status: 'paid' },
				{
					...monthSlips([13])[0],
					id: 3,
					payment_status: 'pending',
					calculation_snapshot: { deputation: DEPUTATION_STAMP },
				},
				{
					// A malformed stamp is still a stamp: classification is
					// fail-closed presence (the payment guards' classifier), so
					// this slip stays out of regular payment too.
					...monthSlips([14])[0],
					id: 4,
					payment_status: 'paid',
					calculation_snapshot: { deputation: { deployment_id: 5 } },
				},
			],
		};

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		// The whole-run numbers are untouched: both streams, deputation included.
		expect(body.data.summary.headcount).toBe(4);
		expect(body.data.summary.paid_slips).toBe(2);
		expect(body.data.summary.unpaid_net_pay).toBe(200);
		expect(body.data.summary.is_paid).toBe(false);
		// regular_payment covers only the unstamped slips, names included; the
		// zero-hour deputation slip is deputation like any other.
		expect(body.data.summary.regular_payment).toEqual({
			headcount: 2,
			paid_slips: 1,
			unpaid_net_pay: 100,
			outstanding: [{ id: 1, name: 'Employee 11', employee_code: 'EMP011' }],
		});
	});

	it('reports no regular outstanding when only deputation slips remain unpaid (#520)', async () => {
		grant('payroll:read');
		state = {
			run: { ...DRAFT_RUN, status: 'finalized' },
			slips: [
				{ ...monthSlips([11])[0], id: 1, payment_status: 'paid' },
				{
					...monthSlips([13])[0],
					id: 3,
					payment_status: 'pending',
					calculation_snapshot: { deputation: DEPUTATION_STAMP },
				},
			],
		};

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.summary.unpaid_net_pay).toBe(100);
		expect(body.data.summary.is_paid).toBe(false);
		expect(body.data.summary.regular_payment).toEqual({
			headcount: 1,
			paid_slips: 1,
			unpaid_net_pay: 0,
			outstanding: [],
		});
	});

	it("returns the month's run status with money-library totals", async () => {
		grant('payroll:read');
		state = {
			run: DRAFT_RUN,
			slips: [
				{
					...monthSlips([11])[0],
					gross: '48000.00',
					total_earnings: '48000.00',
					total_deductions: '200.10',
					net_pay: '47799.90',
					total_employer_contributions: '150.00',
				},
				{
					...monthSlips([12])[0],
					gross: '31405.46',
					total_earnings: '31405.46',
					total_deductions: '0.20',
					net_pay: '31405.26',
					total_employer_contributions: '150.00',
				},
			],
		};

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.run).toMatchObject({ id: 7, status: 'draft' });
		expect(body.data.summary.total_gross).toBe(79405.46);
		expect(body.data.summary.total_deductions).toBe(200.3);
		expect(body.data.summary.total_net_pay).toBe(79205.16);
		expect(body.data.summary.total_employer_contribution).toBe(300);
	});

	it("sums the slips' own earnings, never the contractual gross", async () => {
		grant('payroll:read');
		state = {
			run: DRAFT_RUN,
			slips: [
				{
					...monthSlips([11])[0],
					gross: '45000.00',
					total_earnings: '54000.00',
					total_deductions: '2000.00',
					net_pay: '52000.00',
					total_employer_contributions: '3250.00',
				},
			],
		};

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.summary.total_gross).toBe(54000);
		expect(body.data.summary.total_net_pay).toBe(52000);
	});

	it('summarises February at the stored PT, deductions and net (#513)', async () => {
		grant('payroll:read');
		state = {
			run: { ...DRAFT_RUN, month: 2 },
			slips: [
				{
					...monthSlips([11])[0],
					gross: '45000.00',
					total_earnings: '54000.00',
					total_deductions: '2000.00',
					net_pay: '52000.00',
					total_employer_contributions: '3250.00',
					pt: '200.00',
				},
			],
		};

		const res = await GET(runRequest('2026-02-01'));

		const body = await res.json();
		// February stands as stored: PT ₹200 is never re-priced to a flat
		// ₹300 at display time, so the sign-off dialog quotes the slip's own
		// deductions ₹2,000 and net ₹52,000.
		expect(body.data.summary.total_deductions).toBe(2000);
		expect(body.data.summary.total_net_pay).toBe(52000);
	});

	it('reports a draft as ready only when the live roster has no gap', async () => {
		grant('payroll:read');
		state = { run: DRAFT_RUN, slips: monthSlips([11, 12]) };

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.readiness).toMatchObject({
			basis: 'live',
			eligible_count: 2,
			slip_count: 2,
			missing_slip_count: 0,
			missing_profile_count: 0,
			ambiguous_salary_count: 0,
			unpriced_salary_count: 0,
			employment_issue_count: 0,
			unexpected_slip_count: 0,
			excluded_count: 0,
			can_finalize: true,
		});
	});

	it('names a missing-slip employee’s draft blockers instead of the generate prompt', async () => {
		grant('payroll:read');
		state = { run: DRAFT_RUN, slips: monthSlips([11]) };
		mocks.mockLoadPayrollDraftCalculation.mockResolvedValue({
			status: 'blocked',
			blockers: [
				{
					code: 'missing_attendance',
					message: 'No attendance record for 2026-08-03',
					action: 'Record attendance for the missing days.',
				},
				{
					code: 'fallback_unconfirmed',
					message: '2026-08-03: attendance fallback needs confirmation',
					action: 'Confirm the fallback minutes in Payroll Time Review.',
				},
				{
					code: 'fallback_unconfirmed',
					message: '2026-08-04: attendance fallback needs confirmation',
					action: 'Confirm the fallback minutes in Payroll Time Review.',
				},
			],
		});

		const res = await GET(runRequest('2026-08-01'));

		expect(res.status).toBe(200);
		const body = await res.json();
		const readiness = body.data.readiness;
		expect(mocks.mockLoadPayrollDraftCalculation).toHaveBeenCalledWith(
			expect.anything(),
			ELIGIBLE_MEMBERS[1],
			'2026-08-01'
		);
		expect(readiness.blockers).toEqual([
			expect.objectContaining({
				employee_id: 12,
				name: 'Ravi Kumar',
				code: 'missing_attendance',
				message: 'No attendance record for 2026-08-03',
				action: 'Record attendance for the missing days.',
			}),
			expect.objectContaining({
				employee_id: 12,
				name: 'Ravi Kumar',
				code: 'fallback_unconfirmed',
				message: expect.stringContaining('2 days affected'),
				action: 'Confirm the fallback minutes in Payroll Time Review.',
			}),
		]);
		expect(
			readiness.blockers.some((blocker) => blocker.code === 'missing_slip')
		).toBe(false);
		expect(readiness.roster.blockers).toEqual(readiness.blockers);
	});

	it('names stale drafts and refuses readiness while any remains (#510)', async () => {
		grant('payroll:read');
		state = { run: DRAFT_RUN, slips: monthSlips([11, 12]) };
		mocks.mockLoadStalePayrollEmployees.mockResolvedValue([
			{
				employee_id: 11,
				employee_name: 'Asha Rao',
				reason: 'terms_changed',
			},
		]);

		const res = await GET(runRequest('2026-08-01'));

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.readiness.stale_employees).toEqual([
			{
				employee_id: 11,
				employee_name: 'Asha Rao',
				reason: 'terms_changed',
			},
		]);
		expect(body.data.readiness.can_finalize).toBe(false);
		expect(mocks.mockLoadStalePayrollEmployees).toHaveBeenCalledWith(
			expect.anything(),
			'2026-08-01',
			ELIGIBLE_MEMBERS,
			state.slips
		);
	});

	it('reports an empty stale list when every draft is current (#510)', async () => {
		grant('payroll:read');
		state = { run: DRAFT_RUN, slips: monthSlips([11, 12]) };

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.readiness.stale_employees).toEqual([]);
		expect(body.data.readiness.can_finalize).toBe(true);
	});

	it('counts every live gap and refuses readiness while any remains', async () => {
		grant('payroll:read');
		state = { run: DRAFT_RUN, slips: monthSlips([11, 99]) };
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(
			roster(
				[
					ELIGIBLE_MEMBERS[0],
					member(12, 'EMP012', 'Ravi Kumar', {
						salary_profile: null,
						profile_source: null,
						profile_id: null,
						salary_type: null,
					}),
					member(13, 'EMP013', 'Future Hire', {
						issue: 'employment_dates_missing',
						employment_start: null,
					}),
					member(14, 'EMP014', 'Meera Nair'),
				],
				[
					{
						employee_id: 40,
						employee_code: 'EMP040',
						name: 'Left Before Month',
						reason: 'not_employed',
					},
				]
			)
		);

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.readiness).toMatchObject({
			basis: 'live',
			eligible_count: 2, // 11 and 14
			slip_count: 2,
			missing_slip_count: 1, // 14 has no slip
			missing_profile_count: 1, // 12
			ambiguous_salary_count: 0,
			unpriced_salary_count: 0,
			employment_issue_count: 1, // 13
			unexpected_slip_count: 1, // slip for 99
			excluded_count: 1,
			can_finalize: false,
		});
	});

	it('counts salary ambiguity and unpriced agreements apart from employment review', async () => {
		grant('payroll:read');
		state = { run: DRAFT_RUN, slips: monthSlips([11]) };
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(
			roster([
				ELIGIBLE_MEMBERS[0],
				member(12, 'EMP012', 'Ravi Kumar', {
					salary_profile: null,
					profile_source: null,
					profile_id: null,
					salary_type: null,
					salary_issue: 'salary_profile_ambiguous',
					salary_conflict_ids: [21, 22],
				}),
				member(13, 'EMP013', 'Meera Nair', {
					salary_profile: { employer_cost: 26_000 },
					pay_terms_issue: 'pay_basis_missing',
					salary_issue: 'salary_ctc_missing',
					salary_ctc_source: 'none',
				}),
			])
		);

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.readiness).toMatchObject({
			basis: 'live',
			eligible_count: 1,
			slip_count: 1,
			missing_slip_count: 0,
			missing_profile_count: 0,
			ambiguous_salary_count: 1,
			unpriced_salary_count: 1,
			employment_issue_count: 0,
			unexpected_slip_count: 0,
			excluded_count: 0,
			can_finalize: false,
		});
	});

	it('uses the saved roster for a locked run instead of live profiles', async () => {
		grant('payroll:read');
		state = {
			run: { ...DRAFT_RUN, status: 'finalized' },
			slips: monthSlips([11]),
		};
		mocks.mockLoadFrozenPayrollRunRoster.mockResolvedValue(frozenRoster());
		// A future hire in the live roster must not join the historical report.
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(
			roster([...ELIGIBLE_MEMBERS, member(13, 'EMP013', 'Future Hire')])
		);

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.readiness).toMatchObject({
			basis: 'frozen',
			eligible_count: 2,
			slip_count: 1,
			missing_slip_count: 1,
			missing_profile_count: 0,
			ambiguous_salary_count: 0,
			unpriced_salary_count: 0,
			employment_issue_count: 0,
			unexpected_slip_count: 0,
			excluded_count: 0,
			can_finalize: false,
		});
		expect(mocks.mockLoadPayrollRunRoster).not.toHaveBeenCalled();
	});

	it('labels a locked run with no saved roster as legacy without promising a count', async () => {
		grant('payroll:read');
		state = {
			run: { ...DRAFT_RUN, status: 'finalized' },
			slips: monthSlips([11, 12]),
		};
		mocks.mockLoadFrozenPayrollRunRoster.mockResolvedValue(null);

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.readiness).toMatchObject({
			basis: 'legacy',
			eligible_count: null,
			slip_count: 2,
			missing_slip_count: 0,
			missing_profile_count: 0,
			ambiguous_salary_count: 0,
			unpriced_salary_count: 0,
			employment_issue_count: 0,
			unexpected_slip_count: 0,
			excluded_count: 0,
			can_finalize: false,
		});
		// No roster is invented for a legacy run: membership cannot be proven.
		expect(body.data.readiness.roster.members).toEqual([]);
		expect(body.data.readiness.blockers).toEqual([]);
		expect(mocks.mockLoadPayrollRunRoster).not.toHaveBeenCalled();
	});

	it('returns the whole-month roster review: both streams, dates, partial months and named blockers', async () => {
		grant('payroll:read');
		state = { run: DRAFT_RUN, slips: monthSlips([11]) };
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(
			roster([
				ELIGIBLE_MEMBERS[0],
				member(13, 'EMP013', 'Tara Menon', {
					employee_type: 'Contract',
					salary_type: 'contract',
					profile_id: 30,
					employment_start: '2026-08-12',
					profile_date: '2026-08-12',
				}),
				member(14, 'EMP014', 'Kabir Shah', {
					employee_type: 'Contract',
					salary_profile: null,
					profile_source: null,
					profile_id: null,
					salary_type: null,
				}),
			])
		);

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		const readiness = body.data.readiness;
		expect(readiness.stream_counts).toEqual({
			payroll: 1,
			contract: 1,
			unresolved: 1,
		});
		expect(readiness.partial_month_count).toBe(1);
		expect(readiness.roster.basis).toBe('live');
		expect(readiness.roster.members).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: 'Tara Menon',
					pay_stream: 'contract',
					employment_start: '2026-08-12',
					partial_month: true,
					joined_in_month: true,
					has_slip: false,
				}),
				expect.objectContaining({
					name: 'Kabir Shah',
					pay_stream: 'unresolved',
					employment_start: '2026-01-01',
				}),
			])
		);
		// The Contract-stream and unresolved-agreement blockers are in the
		// same whole-month list a Payroll-filtered view must still surface.
		expect(readiness.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: 'Tara Menon',
					code: 'missing_slip',
					pay_stream: 'contract',
				}),
				expect.objectContaining({
					name: 'Kabir Shah',
					code: 'salary_profile_missing',
				}),
			])
		);
		expect(
			readiness.blockers.find((b) => b.name === 'Kabir Shah').action
		).toMatch(/Salary Profile/);
	});

	it('returns frozen roster members with dates and streams for a locked run', async () => {
		grant('payroll:read');
		state = {
			run: { ...DRAFT_RUN, status: 'finalized' },
			slips: monthSlips([11]),
		};
		const frozenMembers = [
			...ELIGIBLE_MEMBERS,
			member(13, 'EMP013', 'Tara Menon', {
				employee_type: 'Contract',
				salary_type: 'contract',
				profile_id: 30,
				employment_start: '2026-08-12',
				profile_date: '2026-08-12',
				employment_end: null,
			}),
		];
		mocks.mockLoadFrozenPayrollRunRoster.mockResolvedValue(
			frozenRoster(frozenMembers)
		);

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		const readiness = body.data.readiness;
		expect(readiness.basis).toBe('frozen');
		expect(readiness.roster.basis).toBe('frozen');
		expect(readiness.roster.version).toBe(1);
		expect(readiness.stream_counts).toEqual({
			payroll: 2,
			contract: 1,
			unresolved: 0,
		});
		expect(readiness.partial_month_count).toBe(1);
		expect(
			readiness.roster.members.find((m) => m.name === 'Tara Menon')
		).toMatchObject({
			pay_stream: 'contract',
			employment_start: '2026-08-12',
			partial_month: true,
			joined_in_month: true,
			has_slip: false,
		});
		expect(readiness.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: 'Tara Menon', code: 'missing_slip' }),
				expect.objectContaining({ name: 'Ravi Kumar', code: 'missing_slip' }),
			])
		);
		expect(mocks.mockLoadPayrollRunRoster).not.toHaveBeenCalled();
	});
});
