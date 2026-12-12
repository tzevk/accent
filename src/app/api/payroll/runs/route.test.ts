import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantFor } from '../test-perms';

const mocks = vi.hoisted(() => ({
	mockDbConnect: vi.fn(),
	mockEnsurePermission: vi.fn(),
	mockExecute: vi.fn(),
	mockLoadPayrollRunRoster: vi.fn(),
	mockLoadFrozenPayrollRunRoster: vi.fn(),
	mockResolveActivation: vi.fn(),
	mockDiscoverCandidates: vi.fn(),
	mockLoadDraftReview: vi.fn(),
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
vi.mock('@/lib/payroll-run-roster', () => ({
	loadPayrollRunRoster: mocks.mockLoadPayrollRunRoster,
	loadFrozenPayrollRunRoster: mocks.mockLoadFrozenPayrollRunRoster,
}));
vi.mock('@/server/payroll/generation-wiring', () => ({
	resolvePayrollGenerationActivation: mocks.mockResolveActivation,
	discoverPayrollGenerationCandidates: mocks.mockDiscoverCandidates,
}));
vi.mock('@/lib/payroll-draft-review', () => ({
	loadDraftReview: mocks.mockLoadDraftReview,
}));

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
	salary_profile: { employer_cost: 26_000 },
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

const candidate = (
	employeeId: number,
	code: string,
	name: string,
	overrides: Record<string, unknown> = {}
) => ({
	employeeId,
	employeeCode: code,
	name,
	employmentIssue: null,
	salaryType: 'monthly',
	...overrides,
});

const frappeSlip = (employeeId: number) => ({
	...monthSlips([employeeId])[0],
	id: employeeId,
	salary_profile_source: 'payroll_agreements',
});

interface RunsState {
	run: Record<string, unknown> | null;
	slips: unknown[];
	cutoverMonth?: string | null;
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
			if (text.includes('FROM payroll_cutover')) {
				return [
					[
						{
							cutover_month: state.cutoverMonth ?? null,
							reviewed_by: null,
							reviewed_at: null,
							reason: null,
						},
					],
					undefined,
				];
			}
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
		mocks.mockResolveActivation.mockResolvedValue({ kind: 'missing' });
		mocks.mockDiscoverCandidates.mockResolvedValue([]);
		mocks.mockLoadDraftReview.mockResolvedValue({
			slip_count: 0,
			stale_count: 0,
			slips: [],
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
			total_employer_contribution: 0,
			paid_slips: 0,
			is_paid: false,
			submitted_slips: 0,
			unsubmitted_slips: 0,
		});
		// Nothing is recorded, published, or payable yet.
		expect(body.data.submission).toMatchObject({
			complete: false,
			eligible_count: 0,
			submitted_count: 0,
			unsubmitted_count: 0,
			submitted: [],
			unsubmitted: [],
		});
		expect(body.data.readiness).toMatchObject({
			basis: 'live',
			eligible_count: 0,
			ready_count: 0,
			slip_count: 0,
			missing_slip_count: 0,
			missing_profile_count: 0,
			ambiguous_salary_count: 0,
			unpriced_salary_count: 0,
			employment_issue_count: 0,
			unexpected_slip_count: 0,
			excluded_count: 0,
			people: [],
			slips_outside_roster: [],
			can_finalize: false,
		});
	});

	it('reports per-slip submission for a processing run from the live roster', async () => {
		grant('payroll:read');
		state = {
			run: { ...DRAFT_RUN, status: 'processing' },
			slips: [
				{
					...monthSlips([11])[0],
					submitted_at: '2026-09-01 10:00:00',
					submitted_by: 5,
				},
				{ ...monthSlips([12])[0], id: 2, net_pay: '-50.00' },
			],
		};

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.summary).toMatchObject({
			submitted_slips: 1,
			unsubmitted_slips: 1,
		});
		expect(body.data.submission).toMatchObject({
			complete: false,
			eligible_count: 2,
			submitted_count: 1,
			unsubmitted_count: 1,
		});
		expect(body.data.submission.submitted[0].slip_id).toBe(1);
		expect(body.data.submission.unsubmitted[0]).toMatchObject({
			slip_id: 2,
			reason: 'negative_net_pay',
		});
		// A processing month is still reviewable and submittable, so it reads the
		// live roster rather than claiming a frozen one.
		expect(body.data.readiness.basis).toBe('live');
	});

	it('reads a finalized run submission against its saved roster', async () => {
		grant('payroll:read');
		state = {
			run: { ...DRAFT_RUN, status: 'finalized' },
			slips: monthSlips([11, 12]).map((slip) => ({
				...slip,
				submitted_at: '2026-09-01 10:00:00',
				submitted_by: 5,
			})),
		};
		mocks.mockLoadFrozenPayrollRunRoster.mockResolvedValue(frozenRoster());

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.submission).toMatchObject({
			complete: true,
			eligible_count: 2,
			submitted_count: 2,
			unsubmitted_count: 0,
			unsubmitted: [],
		});
		expect(body.data.readiness.basis).toBe('frozen');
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
		expect(body.data.summary.is_paid).toBe(true);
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

	it('corrects February PT the way the run dashboard does', async () => {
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
		// February's PT is a flat 300 for everyone: the 200 stored is corrected by
		// the difference, so the dialog that asks for sign-off cannot disagree with
		// the dashboard's own Net Pay for the same slip.
		expect(body.data.summary.total_deductions).toBe(2100);
		expect(body.data.summary.total_net_pay).toBe(51900);
	});

	it('keeps an agreed February slip’s recorded PT and totals', async () => {
		grant('payroll:read');
		state = {
			run: { ...DRAFT_RUN, month: 2 },
			slips: [
				{
					...monthSlips([11])[0],
					pay_basis: 'monthly',
					agreed_monthly_gross: '50000.00',
					gross: '50000.00',
					total_earnings: '50000.00',
					total_deductions: '2000.00',
					net_pay: '48000.00',
					total_employer_contributions: '3250.00',
					pt: '200.00',
				},
			],
		};

		const res = await GET(runRequest('2026-02-01'));

		const body = await res.json();
		// Agreed slips record the PT they priced; the legacy flat-February rule
		// applies only to rows with no Pay Basis.
		expect(body.data.summary.total_deductions).toBe(2000);
		expect(body.data.summary.total_net_pay).toBe(48000);
	});

	it('reports a draft as ready only when the live roster has no gap', async () => {
		grant('payroll:read');
		state = { run: DRAFT_RUN, slips: monthSlips([11, 12]) };

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.readiness).toMatchObject({
			basis: 'live',
			eligible_count: 2,
			ready_count: 2,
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
		expect(body.data.readiness.people).toEqual([
			expect.objectContaining({
				employee_id: 11,
				employee_code: 'EMP011',
				state: 'ready',
				reason: null,
				has_slip: true,
				fix: null,
			}),
			expect.objectContaining({
				employee_id: 12,
				employee_code: 'EMP012',
				state: 'ready',
				reason: null,
				has_slip: true,
				fix: null,
			}),
		]);
	});

	it('flags only the Employee whose draft sources moved stale', async () => {
		grant('payroll:read');
		state = { run: DRAFT_RUN, slips: monthSlips([11, 12]) };
		mocks.mockLoadDraftReview.mockResolvedValue({
			slip_count: 2,
			stale_count: 1,
			slips: [
				{
					slip_id: 1,
					employee_id: 11,
					stale: true,
					reasons: [
						{
							code: 'timesheet_resubmitted',
							label: 'The Timesheet was resubmitted at a new version',
						},
					],
				},
				{ slip_id: 2, employee_id: 12, stale: false, reasons: [] },
			],
		});

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.draft_review).toEqual({
			slip_count: 2,
			stale_count: 1,
		});
		expect(body.data.readiness.stale_count).toBe(1);
		expect(
			body.data.readiness.people.map(
				(person: {
					employee_id: number;
					stale: boolean;
					stale_reasons: { code: string }[];
				}) => [
					person.employee_id,
					person.stale,
					person.stale_reasons.map((reason) => reason.code),
				]
			)
		).toEqual([
			[11, true, ['timesheet_resubmitted']],
			[12, false, []],
		]);
		// One roster snapshot answers both the completeness panel and staleness.
		expect(mocks.mockLoadPayrollRunRoster).toHaveBeenCalledTimes(1);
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
			ready_count: 1, // 11 has a slip; 14 does not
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
		expect(
			body.data.readiness.people.map(
				(person: {
					employee_id: number;
					state: string;
					reason: string | null;
				}) => [person.employee_id, person.state, person.reason]
			)
		).toEqual([
			[11, 'ready', null],
			[12, 'excluded', 'salary_profile_missing'],
			[13, 'excluded', 'employment_dates_missing'],
			[14, 'excluded', 'missing_slip'],
			[40, 'excluded', 'not_employed_in_month'],
		]);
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
			ready_count: 1,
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
		expect(
			body.data.readiness.people.map(
				(person: {
					employee_id: number;
					reason: string | null;
					detail: string | null;
				}) => [person.employee_id, person.reason, person.detail]
			)
		).toEqual([
			[11, null, null],
			[12, 'salary_profile_ambiguous', 'Covering agreement ids 21, 22'],
			[13, 'salary_ctc_missing', null],
		]);
		expect(body.data.readiness.people[1].fix).toEqual({
			label: 'Open Salary Profile',
			href: '/admin/payroll/salary-profiles/12?date=2026-08-01',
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
			ready_count: 1,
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
		expect(
			body.data.readiness.people.map(
				(person: {
					employee_id: number;
					state: string;
					reason: string | null;
				}) => [person.employee_id, person.state, person.reason]
			)
		).toEqual([
			[11, 'ready', null],
			[12, 'excluded', 'missing_slip'],
		]);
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
			ready_count: 0,
			slip_count: 2,
			missing_slip_count: 0,
			missing_profile_count: 0,
			ambiguous_salary_count: 0,
			unpriced_salary_count: 0,
			employment_issue_count: 0,
			unexpected_slip_count: 0,
			excluded_count: 0,
			people: [],
			slips_outside_roster: [],
			can_finalize: false,
		});
		expect(mocks.mockLoadPayrollRunRoster).not.toHaveBeenCalled();
	});

	it('does not correct February PT for a Frappe-priced slip', async () => {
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
					salary_profile_source: 'payroll_agreements',
				},
			],
		};

		const res = await GET(runRequest('2026-02-01'));

		const body = await res.json();
		// The recorded Frappe source exempts the slip from the legacy flat
		// February PT correction (which would report 2100 / 51900).
		expect(body.data.summary.total_deductions).toBe(2000);
		expect(body.data.summary.total_net_pay).toBe(52000);
		const slipSql = mocks.mockExecute.mock.calls
			.map(([sql]) => String(sql))
			.find((sql) => sql.includes('FROM payroll_slips'));
		expect(slipSql).toContain('ps.salary_profile_source');
	});

	it('answers draft readiness from the activated candidate population', async () => {
		grant('payroll:read');
		mocks.mockResolveActivation.mockResolvedValue({
			kind: 'found',
			startMonth: '2026-08',
		});
		mocks.mockDiscoverCandidates.mockResolvedValue([
			candidate(11, 'EMP011', 'Asha Rao'),
			candidate(13, 'EMP013', 'Meera Nair'),
			candidate(14, 'EMP014', 'Future Hire', {
				employmentIssue: 'employment_dates_missing',
			}),
		]);
		state = {
			run: DRAFT_RUN,
			slips: [
				frappeSlip(11),
				{
					...monthSlips([13])[0],
					salary_profile_source: 'employee_salary_profile',
				},
				monthSlips([99])[0],
			],
		};

		const res = await GET(runRequest('2026-08-01'));

		expect(res.status).toBe(200);
		const body = await res.json();
		// Meera's legacy-priced slip is no Frappe slip, so she counts as
		// missing hers; her missing legacy profile is not a gap here.
		expect(body.data.readiness).toEqual({
			basis: 'live',
			eligible_count: 2,
			slip_count: 3,
			missing_slip_count: 1,
			missing_profile_count: 0,
			ambiguous_salary_count: 0,
			unpriced_salary_count: 0,
			employment_issue_count: 1,
			unexpected_slip_count: 1,
			excluded_count: 0,
			can_finalize: false,
			people: [],
			stale_count: 0,
		});
		expect(mocks.mockDiscoverCandidates).toHaveBeenCalledWith(
			expect.objectContaining({ execute: mocks.mockExecute }),
			{
				month: '2026-08-01',
				start: '2026-08-01',
				end: '2026-08-31',
				scopeIds: null,
				lock: false,
			}
		);
	});

	it('reports an activated draft ready when every candidate has a Frappe slip', async () => {
		grant('payroll:read');
		mocks.mockResolveActivation.mockResolvedValue({
			kind: 'found',
			startMonth: '2026-08',
		});
		mocks.mockDiscoverCandidates.mockResolvedValue([
			candidate(11, 'EMP011', 'Asha Rao'),
			candidate(13, 'EMP013', 'Meera Nair'),
		]);
		state = { run: DRAFT_RUN, slips: [frappeSlip(11), frappeSlip(13)] };

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.readiness).toEqual({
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
			people: [],
			stale_count: 0,
		});
	});

	it('fails closed when activation is blocked instead of answering from the legacy roster', async () => {
		grant('payroll:read');
		mocks.mockResolveActivation.mockResolvedValue({
			kind: 'blocked',
			code: 'payroll_activation_invalid',
			message:
				'PAYROLL_FRAPPE_START_MONTH "2026-13" is not a valid YYYY-MM start month for the Frappe payroll calculation.',
		});

		const res = await GET(runRequest('2026-08-01'));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(body.code).toBe('payroll_activation_invalid');
		expect(body.error).toContain('not a valid YYYY-MM start month');
		expect(mocks.mockDiscoverCandidates).not.toHaveBeenCalled();
	});

	it('counts a saved Payroll Agreement member in a locked run without consulting activation', async () => {
		grant('payroll:read');
		state = {
			run: { ...DRAFT_RUN, status: 'finalized' },
			slips: monthSlips([13]),
		};
		mocks.mockLoadFrozenPayrollRunRoster.mockResolvedValue(
			frozenRoster([
				member(13, 'EMP013', 'Meera Nair', {
					salary_profile: null,
					profile_source: 'payroll_agreements',
					profile_id: 502,
				}),
			])
		);

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		expect(body.data.readiness).toEqual({
			basis: 'frozen',
			eligible_count: 1,
			ready_count: 1,
			slip_count: 1,
			missing_slip_count: 0,
			missing_profile_count: 0,
			ambiguous_salary_count: 0,
			unpriced_salary_count: 0,
			employment_issue_count: 0,
			unexpected_slip_count: 0,
			excluded_count: 0,
			can_finalize: false,
			people: [
				{
					employee_id: 13,
					employee_code: 'EMP013',
					name: 'Meera Nair',
					employee_type: null,
					employment_start: '2026-01-01',
					employment_end: null,
					profile_date: '2026-08-01',
					pay_basis: null,
					salary_type: 'monthly',
					slip_id: 1,
					slip_payment_status: 'pending',
					has_slip: true,
					state: 'ready',
					reason: null,
					reason_label: null,
					detail: null,
					fix: null,
					stale: false,
					stale_reasons: [],
					submitted_at: null,
				},
			],
			slips_outside_roster: [],
			stale_count: 0,
		});
		expect(mocks.mockResolveActivation).not.toHaveBeenCalled();
		expect(mocks.mockLoadPayrollRunRoster).not.toHaveBeenCalled();
	});

	it('names every expected employee with a ready/excluded state, reason and fixing link', async () => {
		grant('payroll:read');
		state = {
			run: DRAFT_RUN,
			slips: [
				{ ...monthSlips([11])[0], id: 301 },
				{
					...monthSlips([99])[0],
					id: 501,
					employee_code: 'EMP099',
					name: 'Outside Person',
				},
			],
		};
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
					member(13, 'EMP013', 'Meera Nair', {
						salary_profile: null,
						salary_issue: 'salary_profile_ambiguous',
						salary_conflict_ids: [21, 22],
					}),
					member(14, 'EMP014', 'Kiran Shah', {
						salary_issue: 'salary_ctc_invalid',
					}),
					member(15, 'EMP015', 'Dates To Fix', {
						issue: 'employment_dates_invalid',
						employment_start: null,
					}),
					member(16, 'EMP016', 'No Slip Yet'),
				],
				[
					{
						employee_id: 40,
						employee_code: 'EMP040',
						name: 'Left Before Month',
						reason: 'Employment ended 2026-07-20 (before 2026-08-01)',
					},
				]
			)
		);

		const res = await GET(runRequest('2026-08-01'));

		const body = await res.json();
		const readiness = body.data.readiness;
		expect(readiness).toMatchObject({
			basis: 'live',
			eligible_count: 2,
			ready_count: 1,
			slip_count: 2,
			missing_slip_count: 1,
			missing_profile_count: 1,
			ambiguous_salary_count: 1,
			unpriced_salary_count: 1,
			employment_issue_count: 1,
			unexpected_slip_count: 1,
			excluded_count: 1,
			can_finalize: false,
		});

		const person = (employeeId: number) =>
			readiness.people.find(
				(person: { employee_id: number }) => person.employee_id === employeeId
			);

		expect(readiness.people).toHaveLength(7);
		expect(
			readiness.people.map(
				(person: { employee_code: string }) => person.employee_code
			)
		).toEqual([
			'EMP011',
			'EMP012',
			'EMP013',
			'EMP014',
			'EMP015',
			'EMP016',
			'EMP040',
		]);

		expect(person(11)).toMatchObject({
			state: 'ready',
			reason: null,
			reason_label: null,
			has_slip: true,
			fix: null,
		});
		expect(person(12)).toMatchObject({
			state: 'excluded',
			reason: 'salary_profile_missing',
			reason_label: 'No Salary Profile covers the month',
			fix: {
				label: 'Open Salary Profile',
				href: '/admin/payroll/salary-profiles/12?date=2026-08-01',
			},
		});
		expect(person(13)).toMatchObject({
			state: 'excluded',
			reason: 'salary_profile_ambiguous',
			reason_label: 'Overlapping Salary Profiles need review',
			detail: 'Covering agreement ids 21, 22',
			fix: {
				label: 'Open Salary Profile',
				href: '/admin/payroll/salary-profiles/13?date=2026-08-01',
			},
		});
		expect(person(14)).toMatchObject({
			state: 'excluded',
			reason: 'salary_ctc_invalid',
			reason_label: 'The Salary Profile monthly CTC is invalid',
			fix: {
				label: 'Open Salary Profile',
				href: '/admin/payroll/salary-profiles/14?date=2026-08-01',
			},
		});
		expect(person(15)).toMatchObject({
			state: 'excluded',
			reason: 'employment_dates_invalid',
			reason_label: 'Employment dates are invalid',
			fix: { label: 'Open employee details', href: '/employees' },
		});
		expect(person(16)).toMatchObject({
			state: 'excluded',
			reason: 'missing_slip',
			reason_label: 'No Payroll Slip for the month',
			has_slip: false,
			fix: {
				label: 'Generate slips on this run',
				href: '/admin/payroll#payroll-run-actions',
			},
		});
		expect(person(40)).toMatchObject({
			state: 'excluded',
			reason: 'not_employed_in_month',
			reason_label: 'Employment ended 2026-07-20 (before 2026-08-01)',
			fix: { label: 'Open employee details', href: '/employees' },
		});

		// A slip outside the roster is named too, with the slip that fixes it.
		expect(readiness.slips_outside_roster).toEqual([
			{
				slip_id: 501,
				employee_id: 99,
				employee_code: 'EMP099',
				name: 'Outside Person',
				reason: 'slip_outside_roster',
				reason_label:
					'Payroll Slip belongs to no expected member for the month',
				fix: { label: 'Open Payroll Slip', href: '/admin/payroll/slips/501' },
			},
		]);
	});
});
