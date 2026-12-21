import { describe, expect, it } from 'vitest';
import {
	buildFrozenPayrollRunRosterReview,
	buildPayrollRunRoster,
	buildPayrollRunRosterReview,
	freezePayrollRunMembers,
	payrollRunPayStream,
	loadFrozenPayrollRunRoster,
	loadPayrollRunRoster,
	normalizePayrollRunMonth,
	savePayrollRunRoster,
	type PayrollRunAssignmentRow,
	type PayrollRunEmployeeRow,
	type PayrollRunProfileRow,
	type PayrollRunRoster,
	type PayrollRunRosterDb,
	type PayrollRunRosterInput,
} from './payroll-run-roster';

const MONTH = '2026-10';

function employee(
	overrides: Partial<PayrollRunEmployeeRow> = {}
): PayrollRunEmployeeRow {
	return {
		id: 1,
		employee_id: 'EMP-1',
		name: 'Asha Rao',
		employee_type: 'Payroll',
		status: 'active',
		joining_date: '2026-01-05',
		hire_date: null,
		exit_date: null,
		isDelete: 0,
		...overrides,
	};
}

function profile(
	overrides: Partial<PayrollRunProfileRow> = {}
): PayrollRunProfileRow {
	return {
		id: 10,
		employee_id: 1,
		effective_from: '2026-01-01',
		effective_to: null,
		is_active: 1,
		gross_salary: 30_000,
		salary_type: 'monthly',
		pay_basis: 'monthly',
		monthly_earnings: 30_000,
		...overrides,
	};
}

function assignment(
	overrides: Partial<PayrollRunAssignmentRow> = {}
): PayrollRunAssignmentRow {
	return {
		employee_id: 1,
		user_employee_id: null,
		daily_entries: JSON.stringify([{ date: '2026-10-04', hours: 8 }]),
		...overrides,
	};
}

function build(
	overrides: Partial<PayrollRunRosterInput> = {}
): PayrollRunRoster {
	return buildPayrollRunRoster({
		month: MONTH,
		employees: [],
		canonical_profiles: [],
		legacy_profiles: [],
		slip_employee_ids: [],
		assignments: [],
		...overrides,
	});
}

function onlyMember(roster: PayrollRunRoster) {
	expect(roster.members).toHaveLength(1);
	return roster.members[0];
}

describe('normalizePayrollRunMonth', () => {
	it('accepts YYYY-MM and YYYY-MM-01 and always returns the first day', () => {
		expect(normalizePayrollRunMonth('2026-10')).toBe('2026-10-01');
		expect(normalizePayrollRunMonth(' 2026-10-01 ')).toBe('2026-10-01');
	});

	it('rejects a day that is not the first of the month', () => {
		expect(() => normalizePayrollRunMonth('2026-10-02')).toThrow();
		expect(() => normalizePayrollRunMonth('2026-13')).toThrow();
		expect(() => normalizePayrollRunMonth('October')).toThrow();
	});
});

describe('month employment eligibility', () => {
	it('excludes a November joiner from October even with a backdated profile', () => {
		const roster = build({
			employees: [employee({ joining_date: '2026-11-03' })],
			canonical_profiles: [profile({ effective_from: '2026-08-01' })],
		});

		expect(roster.month).toBe('2026-10-01');
		expect(roster.members).toEqual([]);
		expect(roster.excluded).toHaveLength(1);
		expect(roster.excluded[0]).toMatchObject({
			employee_id: 1,
			employee_code: 'EMP-1',
			name: 'Asha Rao',
		});
		expect(roster.excluded[0].reason).toContain('2026-11-03');
	});

	it('includes a late-entered October hire at their joining date', () => {
		const member = onlyMember(
			build({
				employees: [employee({ joining_date: '2026-10-20' })],
				canonical_profiles: [profile({ effective_from: '2026-10-01' })],
			})
		);

		expect(member).toMatchObject({
			employment_start: '2026-10-20',
			employment_end: null,
			profile_date: '2026-10-20',
			profile_id: 10,
			issue: null,
		});
	});

	it('falls back to hire_date only when joining_date is missing', () => {
		const fromHire = onlyMember(
			build({
				employees: [employee({ joining_date: null, hire_date: '2026-10-12' })],
				canonical_profiles: [profile()],
			})
		);
		expect(fromHire.employment_start).toBe('2026-10-12');
		expect(fromHire.profile_date).toBe('2026-10-12');

		const joiningWins = onlyMember(
			build({
				employees: [
					employee({
						joining_date: '2026-10-05',
						hire_date: '2026-01-01',
					}),
				],
				canonical_profiles: [profile()],
			})
		);
		expect(joiningWins.employment_start).toBe('2026-10-05');
	});

	it('retains an inactive dated leaver employed for part of the month', () => {
		const roster = build({
			employees: [
				employee({
					status: 'inactive',
					joining_date: '2020-01-01',
					exit_date: '2026-10-18',
				}),
			],
			canonical_profiles: [profile()],
		});

		const member = onlyMember(roster);
		expect(roster.excluded).toEqual([]);
		expect(member).toMatchObject({
			employment_start: '2020-01-01',
			employment_end: '2026-10-18',
			issue: null,
		});
	});

	it('excludes a known future hire even when inactive with no exit', () => {
		const roster = build({
			employees: [
				employee({
					status: 'inactive',
					joining_date: '2026-11-03',
					exit_date: null,
				}),
			],
			canonical_profiles: [profile({ effective_from: '2026-08-01' })],
		});

		expect(roster.members).toEqual([]);
		expect(roster.excluded).toHaveLength(1);
		expect(roster.excluded[0].reason).toContain('2026-11-03');
	});

	it('excludes a missing-start leaver whose known exit is before the month', () => {
		const roster = build({
			employees: [
				employee({
					status: 'inactive',
					joining_date: null,
					hire_date: null,
					exit_date: '2026-09-30',
				}),
			],
		});

		expect(roster.members).toEqual([]);
		expect(roster.excluded[0].reason).toContain('2026-09-30');
	});

	it('keeps a missing-start leaver visible when month work contradicts the exit', () => {
		const roster = build({
			employees: [
				employee({
					status: 'inactive',
					joining_date: null,
					hire_date: null,
					exit_date: '2026-09-30',
				}),
			],
			assignments: [assignment()],
		});

		expect(roster.excluded).toEqual([]);
		const member = onlyMember(roster);
		expect(member.issue).toBe('employment_dates_missing');
		expect(member.employment_end).toBe('2026-09-30');
	});

	it('excludes a leaver whose exit is before the month', () => {
		const roster = build({
			employees: [
				employee({
					status: 'inactive',
					joining_date: '2020-01-01',
					exit_date: '2026-09-30',
				}),
			],
			canonical_profiles: [profile()],
		});

		expect(roster.members).toEqual([]);
		expect(roster.excluded[0].reason).toContain('2026-09-30');
	});
});

describe('employment date issues', () => {
	it('names missing employment dates on a plausible payroll candidate', () => {
		const member = onlyMember(
			build({
				employees: [employee({ joining_date: null, hire_date: null })],
			})
		);

		expect(member.issue).toBe('employment_dates_missing');
		expect(member.employment_start).toBeNull();
		expect(member.profile_date).toBe('2026-10-01');
	});

	it('names an inverted employment window instead of guessing', () => {
		const member = onlyMember(
			build({
				employees: [
					employee({
						joining_date: '2026-10-20',
						exit_date: '2026-10-01',
					}),
				],
			})
		);

		expect(member.issue).toBe('employment_dates_invalid');
		expect(member.employment_start).toBe('2026-10-20');
		expect(member.employment_end).toBe('2026-10-01');
	});

	it('names an unparseable date rather than treating the person as absent', () => {
		const member = onlyMember(
			build({
				employees: [employee({ joining_date: 'not-a-date' })],
			})
		);

		expect(member.issue).toBe('employment_dates_invalid');
		expect(member.employment_start).toBeNull();
	});

	it('requires review for an inactive employee with no known end', () => {
		const member = onlyMember(
			build({
				employees: [
					employee({
						status: 'inactive',
						joining_date: '2020-01-01',
						exit_date: null,
					}),
				],
				canonical_profiles: [profile()],
			})
		);

		expect(member.issue).toBe('employment_dates_missing');
		expect(member.employment_start).toBe('2020-01-01');
		expect(member.employment_end).toBeNull();
	});
});

describe('Salary Profile selection', () => {
	it('selects the profile in force at a mid-month joining date', () => {
		const member = onlyMember(
			build({
				employees: [employee({ joining_date: '2026-10-15' })],
				canonical_profiles: [
					profile({
						id: 10,
						gross_salary: 20_000,
						effective_from: '2026-09-01',
						effective_to: '2026-10-14',
					}),
					profile({
						id: 11,
						gross_salary: 24_000,
						effective_from: '2026-10-15',
					}),
				],
			})
		);

		expect(member.profile_date).toBe('2026-10-15');
		expect(member.profile_id).toBe(11);
		expect(member.salary_issue).toBeNull();
		expect(member.salary_profile?.gross_salary).toBe(24_000);
	});

	it('does not reprice an established employee for a mid-month rate edit', () => {
		const member = onlyMember(
			build({
				employees: [employee({ joining_date: '2025-01-01' })],
				canonical_profiles: [
					profile({
						id: 10,
						gross_salary: 20_000,
						effective_from: '2026-09-01',
						effective_to: '2026-10-14',
					}),
					profile({
						id: 11,
						gross_salary: 24_000,
						effective_from: '2026-10-15',
					}),
				],
			})
		);

		expect(member.profile_date).toBe('2026-10-01');
		expect(member.profile_id).toBe(10);
		expect(member.salary_profile?.gross_salary).toBe(20_000);
	});

	it('reports overlapping covering agreements as ambiguous instead of choosing one', () => {
		const member = onlyMember(
			build({
				employees: [employee()],
				canonical_profiles: [
					profile({ id: 10, effective_from: '2026-01-01' }),
					profile({ id: 11, effective_from: '2026-04-01' }),
				],
				// A period-effective legacy row must not hide a canonical conflict.
				legacy_profiles: [profile({ id: 21, effective_from: '2026-01-01' })],
			})
		);

		expect(member.issue).toBeNull();
		expect(member.salary_issue).toBe('salary_profile_ambiguous');
		expect(member.salary_conflict_ids).toEqual([10, 11]);
		expect(member.salary_profile).toBeNull();
		expect(member.profile_source).toBeNull();
		expect(member.profile_id).toBeNull();
		expect(member.salary_type).toBeNull();
	});

	it('refuses to freeze an ambiguous salary without naming an employment problem', () => {
		const roster = build({
			employees: [employee()],
			canonical_profiles: [
				profile({ id: 10, effective_from: '2026-01-01' }),
				profile({ id: 11, effective_from: '2026-04-01' }),
			],
		});

		expect(() => freezePayrollRunMembers(roster)).toThrow(
			/Asha Rao \(EMP-1\).*overlapping Salary Profiles.*10, 11/s
		);
		expect(() => freezePayrollRunMembers(roster)).not.toThrow(/employment/i);
	});

	it('selects the canonical profile over a newer legacy row', () => {
		const member = onlyMember(
			build({
				employees: [employee()],
				canonical_profiles: [
					profile({
						id: 10,
						gross_salary: 20_000,
						effective_from: '2026-01-01',
					}),
				],
				legacy_profiles: [
					profile({
						id: 99,
						gross_salary: 90_000,
						effective_from: '2026-09-01',
					}),
				],
			})
		);

		expect(member.profile_source).toBe('employee_salary_profile');
		expect(member.profile_id).toBe(10);
		expect(member.salary_profile?.gross_salary).toBe(20_000);
	});

	it('falls back to the period-effective legacy agreement only when no canonical agreement covers the anchor', () => {
		const member = onlyMember(
			build({
				employees: [
					employee({
						employee_type: 'Permanent',
						joining_date: '2025-04-01',
					}),
				],
				canonical_profiles: [profile({ id: 10, effective_from: '2026-11-01' })],
				legacy_profiles: [
					profile({
						id: 20,
						gross_salary: 50_000,
						effective_from: '2025-04-01',
					}),
				],
			})
		);

		expect(member.profile_date).toBe('2026-10-01');
		expect(member.profile_source).toBe('salary_structures');
		expect(member.profile_id).toBe(20);
		expect(member.salary_issue).toBeNull();
		expect(member.salary_ctc_source).toBe('gross_salary');
	});

	it('includes a Deputation employee without an agreement as missing-profile', () => {
		const roster = build({
			employees: [
				employee({
					id: 77,
					employee_id: 'EMP-077',
					name: 'Deputed Person',
					employee_type: 'Deputation',
					joining_date: '2026-01-01',
				}),
			],
		});

		expect(roster.members).toHaveLength(1);
		expect(roster.members[0]).toMatchObject({
			employee_id: 77,
			name: 'Deputed Person',
			salary_issue: 'salary_profile_missing',
		});
	});

	it('does not let a future agreement fill an uncovered historical anchor', () => {
		const member = onlyMember(
			build({
				employees: [employee()],
				canonical_profiles: [profile({ id: 10, effective_from: '2026-11-01' })],
			})
		);

		expect(member.salary_issue).toBe('salary_profile_missing');
		expect(member.salary_profile).toBeNull();
		expect(member.profile_id).toBeNull();
	});

	it('treats an explicit canonical zero CTC as a real salary', () => {
		const member = onlyMember(
			build({
				employees: [employee()],
				canonical_profiles: [
					profile({ id: 10, employer_cost: 0, gross_salary: null }),
				],
				legacy_profiles: [profile({ id: 20, gross_salary: 90_000 })],
			})
		);

		expect(member.salary_issue).toBeNull();
		expect(member.profile_source).toBe('employee_salary_profile');
		expect(member.salary_ctc_source).toBe('employer_cost');
		expect(member.salary_profile?.employer_cost).toBe(0);
	});

	it('reports a covering agreement with no CTC without inventing a gross', () => {
		const member = onlyMember(
			build({
				employees: [employee()],
				canonical_profiles: [
					profile({
						id: 10,
						employer_cost: null,
						gross_salary: null,
						gross: null,
					}),
				],
			})
		);

		expect(member.profile_id).toBe(10);
		expect(member.salary_profile).not.toBeNull();
		expect(member.salary_issue).toBe('salary_ctc_missing');
		expect(member.salary_ctc_source).toBe('none');
		// Explicit terms price the month even when legacy CTC fields are empty:
		// the CTC issue stays disclosed for cost reporting, but pay-terms
		// readiness is complete (#514).
		expect(member.pay_terms_issue).toBeNull();
	});

	it('reports a CTC-only agreement as missing explicit Pay Basis terms (#514)', () => {
		const member = onlyMember(
			build({
				employees: [employee()],
				canonical_profiles: [
					profile({
						pay_basis: null,
						monthly_earnings: null,
						hourly_wage: null,
					}),
				],
			})
		);

		expect(member.salary_issue).toBeNull();
		expect(member.pay_terms_issue).toBe('pay_basis_missing');
	});

	it('names the missing explicit amount and conflicting terms per basis (#514)', () => {
		const monthly = onlyMember(
			build({
				employees: [employee()],
				canonical_profiles: [profile({ monthly_earnings: null })],
			})
		);
		expect(monthly.pay_terms_issue).toBe('monthly_earnings_missing');

		const hourly = onlyMember(
			build({
				employees: [employee()],
				canonical_profiles: [
					profile({ pay_basis: 'hourly', monthly_earnings: null }),
				],
			})
		);
		expect(hourly.pay_terms_issue).toBe('hourly_wage_missing');

		const conflicting = onlyMember(
			build({
				employees: [employee()],
				canonical_profiles: [profile({ hourly_wage: 200 })],
			})
		);
		expect(conflicting.pay_terms_issue).toBe('pay_basis_conflicting');
	});

	it('reports an invalid canonical CTC instead of falling through to legacy gross', () => {
		const member = onlyMember(
			build({
				employees: [employee()],
				canonical_profiles: [profile({ id: 10, employer_cost: -1 })],
				legacy_profiles: [profile({ id: 20, gross_salary: 90_000 })],
			})
		);

		expect(member.salary_issue).toBe('salary_ctc_invalid');
		expect(member.salary_ctc_source).toBe('none');
	});

	it('ignores a cancelled canonical agreement and uses the legacy fallback', () => {
		const member = onlyMember(
			build({
				employees: [
					employee({
						employee_type: 'Permanent',
						joining_date: '2025-04-01',
					}),
				],
				canonical_profiles: [
					profile({
						id: 10,
						effective_from: '2026-01-01',
						is_active: 0,
						cancelled_at: '2026-03-01 10:00:00',
					}),
				],
				legacy_profiles: [
					profile({
						id: 20,
						gross_salary: 50_000,
						effective_from: '2025-04-01',
					}),
				],
			})
		);

		expect(member.profile_source).toBe('salary_structures');
		expect(member.profile_id).toBe(20);
		expect(member.salary_issue).toBeNull();
	});

	it('reports competing legacy agreements as ambiguous when no canonical agreement covers', () => {
		const member = onlyMember(
			build({
				employees: [
					employee({
						employee_type: 'Permanent',
						joining_date: '2025-04-01',
					}),
				],
				canonical_profiles: [profile({ id: 10, effective_from: '2026-11-01' })],
				legacy_profiles: [
					profile({ id: 20, effective_from: '2025-04-01' }),
					profile({ id: 21, effective_from: '2026-01-01' }),
				],
			})
		);

		expect(member.salary_issue).toBe('salary_profile_ambiguous');
		expect(member.salary_conflict_ids).toEqual([20, 21]);
		expect(member.profile_source).toBeNull();
		expect(member.salary_profile).toBeNull();
	});
});

describe('candidate membership', () => {
	it('includes a non-Payroll employee paid through a legacy agreement', () => {
		const member = onlyMember(
			build({
				employees: [
					employee({
						employee_type: 'Permanent',
						joining_date: '2025-04-01',
					}),
				],
				legacy_profiles: [
					profile({
						id: 20,
						gross_salary: 50_000,
						pay_type: 'contract',
						salary_type: null,
						effective_from: '2025-04-01',
					}),
				],
			})
		);

		expect(member.employee_type).toBe('Permanent');
		expect(member.profile_source).toBe('salary_structures');
		expect(member.profile_id).toBe(20);
		expect(member.salary_type).toBe('contract');
		expect(member.salary_profile?.gross_salary).toBe(50_000);
	});

	it('includes a Contract employee with no agreement through the missing-profile gate', () => {
		const member = onlyMember(
			build({
				employees: [
					employee({
						employee_type: 'Contract',
						joining_date: '2026-10-02',
					}),
				],
			})
		);

		expect(member.salary_profile).toBeNull();
		expect(member.profile_source).toBeNull();
		expect(member.profile_id).toBeNull();
		expect(member.issue).toBeNull();
	});

	it('does not invent payroll for a directory record with no claim on the month', () => {
		const roster = build({
			employees: [
				employee({
					employee_type: 'Permanent',
					joining_date: '2025-01-01',
				}),
			],
		});

		expect(roster.members).toEqual([]);
		expect(roster.excluded).toEqual([]);
	});

	it('ignores a soft-deleted employee even when a profile and slip exist', () => {
		const roster = build({
			employees: [employee({ isDelete: 1 })],
			canonical_profiles: [profile()],
			slip_employee_ids: [1],
		});

		expect(roster.members).toEqual([]);
		expect(roster.excluded).toEqual([]);
	});
});

describe('work and slip evidence', () => {
	it('includes a non-Payroll employee with real logged hours', () => {
		const member = onlyMember(
			build({
				employees: [
					employee({
						employee_type: 'Intern',
						joining_date: '2025-01-01',
					}),
				],
				assignments: [assignment()],
			})
		);

		expect(member.issue).toBeNull();
		expect(member.salary_profile).toBeNull();
		expect(member.employment_start).toBe('2025-01-01');
	});

	it('uses the linked account employee id when the assignment has none', () => {
		const member = onlyMember(
			build({
				employees: [
					employee({
						id: 7,
						employee_id: 'EMP-7',
						employee_type: 'Intern',
						joining_date: '2025-01-01',
					}),
				],
				assignments: [assignment({ employee_id: null, user_employee_id: 7 })],
			})
		);

		expect(member.employee_id).toBe(7);
	});

	it('excludes External Team Member assignments from Employee payroll evidence', () => {
		const roster = build({
			employees: [employee({ joining_date: '2026-10-20' })],
			canonical_profiles: [profile()],
			assignments: [
				assignment({
					employee_id: null,
					user_employee_id: null,
					user_id: 901,
					user_vendor_id: 9,
					daily_entries: JSON.stringify([{ date: '2026-10-03', hours: 8 }]),
				}),
			],
		});

		expect(roster.excluded).toEqual([]);
		const member = onlyMember(roster);
		expect(member.employee_id).toBe(1);
		expect(member.issue).toBeNull();
	});

	it('names work before the employment start instead of dropping it', () => {
		const member = onlyMember(
			build({
				employees: [employee({ joining_date: '2026-10-20' })],
				canonical_profiles: [profile()],
				assignments: [
					assignment({
						daily_entries: JSON.stringify([{ date: '2026-10-03', hours: 8 }]),
					}),
				],
			})
		);

		expect(member.issue).toBe('work_outside_employment');
	});

	it('names a slip outside the employment window instead of excluding silently', () => {
		const roster = build({
			employees: [employee({ joining_date: '2026-11-03' })],
			slip_employee_ids: [1],
		});

		expect(roster.excluded).toEqual([]);
		const member = onlyMember(roster);
		expect(member.issue).toBe('work_outside_employment');
	});
});

describe('freezePayrollRunMembers', () => {
	it('freezes identity and provenance but no mutable profile money', () => {
		const roster = build({
			employees: [employee({ joining_date: '2026-10-20' })],
			canonical_profiles: [
				profile({
					id: 11,
					gross_salary: 24_000,
					effective_from: '2026-10-01',
				}),
			],
		});
		const [frozen] = freezePayrollRunMembers(roster);

		expect(Object.keys(frozen).sort()).toEqual(
			[
				'employee_code',
				'employee_id',
				'employment_end',
				'employment_start',
				'name',
				'profile_date',
				'profile_id',
				'profile_source',
				'salary_type',
			].sort()
		);
		expect(frozen).toEqual({
			employee_id: 1,
			employee_code: 'EMP-1',
			name: 'Asha Rao',
			employment_start: '2026-10-20',
			employment_end: null,
			profile_date: '2026-10-20',
			profile_source: 'employee_salary_profile',
			profile_id: 11,
			salary_type: 'monthly',
		});
		expect(JSON.stringify(frozen)).not.toContain('gross');
	});

	it('refuses an unresolved employment issue, naming the person', () => {
		const roster = build({
			employees: [employee({ joining_date: null, hire_date: null })],
		});

		expect(() => freezePayrollRunMembers(roster)).toThrow(
			/Asha Rao \(EMP-1\).*employment issue/s
		);
	});

	it('refuses a candidate with no Salary Profile', () => {
		const roster = build({ employees: [employee()] });

		expect(() => freezePayrollRunMembers(roster)).toThrow(
			/Asha Rao \(EMP-1\).*no Salary Profile/s
		);
	});

	it('refuses a covering agreement without explicit pay terms, not as an employment problem (#514)', () => {
		const roster = build({
			employees: [employee()],
			canonical_profiles: [
				profile({ pay_basis: null, monthly_earnings: null, hourly_wage: null }),
			],
		});

		expect(() => freezePayrollRunMembers(roster)).toThrow(
			/Asha Rao \(EMP-1\).*without explicit pay terms/s
		);
		expect(() => freezePayrollRunMembers(roster)).not.toThrow(/employment/i);
	});

	it('freezes an explicit-terms agreement even when its legacy CTC fields are empty (#514)', () => {
		const roster = build({
			employees: [employee()],
			canonical_profiles: [
				profile({ employer_cost: null, gross_salary: null, gross: null }),
			],
		});

		expect(() => freezePayrollRunMembers(roster)).not.toThrow();
	});
});

interface StoredSnapshot {
	runId: number;
	month: string;
	version: number;
	members: string;
	frozenBy: number | null;
	frozenAt: string;
}

function saveDb() {
	const stored: StoredSnapshot[] = [];
	const db: PayrollRunRosterDb = {
		execute: async (sql, params = []) => {
			if (sql.includes('FROM payroll_runs')) {
				return [[{ id: 5, month: 10, year: 2026 }], undefined];
			}
			if (sql.includes('MAX(version)')) {
				const runId = Number(params[0]);
				const versions = stored
					.filter((row) => row.runId === runId)
					.map((row) => row.version);
				return [
					[{ version: versions.length > 0 ? Math.max(...versions) : 0 }],
					undefined,
				];
			}
			if (sql.includes('INSERT INTO payroll_run_rosters')) {
				const [runId, month, version, members, frozenBy] = params;
				stored.push({
					runId: Number(runId),
					month: String(month),
					version: Number(version),
					members: String(members),
					frozenBy:
						frozenBy === null || frozenBy === undefined
							? null
							: Number(frozenBy),
					frozenAt: `2026-11-0${Number(version)} 10:00:00`,
				});
				return [{ affectedRows: 1 }, undefined];
			}
			if (sql.includes('SELECT month, version, frozen_at')) {
				const found = stored.find(
					(row) =>
						row.runId === Number(params[0]) && row.version === Number(params[1])
				);
				return [
					found
						? [
								{
									month: found.month,
									version: found.version,
									frozen_at: found.frozenAt,
								},
							]
						: [],
					undefined,
				];
			}
			throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
		},
	};
	return { db, stored };
}

describe('savePayrollRunRoster', () => {
	it('appends a new immutable version on re-finalization', async () => {
		const { db, stored } = saveDb();
		const roster = build({
			employees: [employee()],
			canonical_profiles: [profile()],
		});

		const first = await savePayrollRunRoster(db, 5, roster, 42);
		const second = await savePayrollRunRoster(db, 5, roster, 43);

		expect(first.version).toBe(1);
		expect(second.version).toBe(2);
		expect(stored).toHaveLength(2);
		expect(stored.map((row) => row.frozenBy)).toEqual([42, 43]);
		expect(JSON.parse(stored[0].members)).toEqual(
			JSON.parse(stored[1].members)
		);
		const frozen = JSON.parse(stored[0].members) as Array<
			Record<string, unknown>
		>;
		expect(frozen[0]).not.toHaveProperty('salary_profile');
		expect(frozen[0]).not.toHaveProperty('gross_salary');
	});

	it('refuses to snapshot a roster with a missing profile before writing', async () => {
		const { db, stored } = saveDb();
		const roster = build({ employees: [employee()] });

		await expect(savePayrollRunRoster(db, 5, roster, 42)).rejects.toThrow(
			/no Salary Profile/
		);
		expect(stored).toEqual([]);
	});
});

interface FrozenDbOptions {
	locked: boolean;
	snapshot?: Record<string, unknown>;
}

function frozenDb(options: FrozenDbOptions) {
	const db: PayrollRunRosterDb = {
		execute: async (sql) => {
			if (sql.includes('FROM payroll_runs')) {
				return [
					options.locked ? [{ id: 5, month: 10, year: 2026 }] : [],
					undefined,
				];
			}
			if (sql.includes('FROM payroll_run_rosters')) {
				return [options.snapshot ? [options.snapshot] : [], undefined];
			}
			throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
		},
	};
	return db;
}

describe('loadFrozenPayrollRunRoster', () => {
	it('returns the latest snapshot of a locked run', async () => {
		const members = freezePayrollRunMembers(
			build({
				employees: [employee()],
				canonical_profiles: [profile()],
			})
		);
		const db = frozenDb({
			locked: true,
			snapshot: {
				month: '2026-10-01',
				version: 2,
				frozen_at: '2026-11-02 10:00:00',
				members: JSON.stringify(members),
			},
		});

		const loaded = await loadFrozenPayrollRunRoster(db, '2026-10');

		expect(loaded).toEqual({
			run_id: 5,
			month: '2026-10-01',
			version: 2,
			frozen_at: '2026-11-02 10:00:00',
			members,
		});
	});

	it('returns null for a draft run even when an older snapshot row exists', async () => {
		const db = frozenDb({
			locked: false,
			snapshot: {
				month: '2026-10-01',
				version: 1,
				frozen_at: null,
				members: '[]',
			},
		});

		await expect(loadFrozenPayrollRunRoster(db, '2026-10')).resolves.toBeNull();
	});

	it('returns null for a locked run that predates snapshots', async () => {
		const db = frozenDb({ locked: true });

		await expect(loadFrozenPayrollRunRoster(db, '2026-10')).resolves.toBeNull();
	});

	it('rejects a malformed stored roster instead of inventing members', async () => {
		const db = frozenDb({
			locked: true,
			snapshot: {
				month: '2026-10-01',
				version: 1,
				frozen_at: null,
				members: JSON.stringify([{ employee_id: 1 }]),
			},
		});

		await expect(loadFrozenPayrollRunRoster(db, '2026-10')).rejects.toThrow(
			/malformed member/
		);
	});

	it('rejects a snapshot member whose employment dates are inverted', async () => {
		const [frozen] = freezePayrollRunMembers(
			build({
				employees: [
					employee({
						joining_date: '2026-10-05',
						exit_date: '2026-10-20',
					}),
				],
				canonical_profiles: [profile()],
			})
		);
		const db = frozenDb({
			locked: true,
			snapshot: {
				month: '2026-10-01',
				version: 1,
				frozen_at: null,
				members: JSON.stringify([
					{
						...frozen,
						employment_start: '2026-10-20',
						employment_end: '2026-10-05',
					},
				]),
			},
		});

		await expect(loadFrozenPayrollRunRoster(db, '2026-10')).rejects.toThrow(
			/malformed member/
		);
	});

	it('rejects a snapshot that repeats an employee', async () => {
		const [frozen] = freezePayrollRunMembers(
			build({
				employees: [employee()],
				canonical_profiles: [profile()],
			})
		);
		const db = frozenDb({
			locked: true,
			snapshot: {
				month: '2026-10-01',
				version: 1,
				frozen_at: null,
				members: JSON.stringify([frozen, frozen]),
			},
		});

		await expect(loadFrozenPayrollRunRoster(db, '2026-10')).rejects.toThrow(
			/repeats employee/
		);
	});
});

describe('loadPayrollRunRoster', () => {
	it('loads only non-deleted employees and normalises the month', async () => {
		const db: PayrollRunRosterDb = {
			execute: async (sql) => {
				if (sql.includes('FROM employee_salary_profile')) {
					return [[profile({ employee_id: 1 })], undefined];
				}
				if (sql.includes('FROM salary_structures')) return [[], undefined];
				if (sql.includes('FROM payroll_slips')) return [[], undefined];
				if (sql.includes('FROM logged_activity_assignments'))
					return [[], undefined];
				if (sql.includes('FROM employees')) {
					return [
						[
							employee({ joining_date: '2026-10-20' }),
							employee({
								id: 2,
								employee_id: 'EMP-2',
								name: 'Deleted Person',
								isDelete: 1,
								joining_date: '2026-10-01',
							}),
						],
						undefined,
					];
				}
				throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
			},
		};

		const roster = await loadPayrollRunRoster(db, '2026-10');

		expect(roster.month).toBe('2026-10-01');
		expect(roster.members.map((member) => member.employee_id)).toEqual([1]);
	});

	it('locks scoped Employees ascending before re-reading their current terms', async () => {
		const calls: Array<{
			sql: string;
			params: Array<string | number | boolean | null>;
		}> = [];
		const db: PayrollRunRosterDb = {
			execute: async (sql, params = []) => {
				const text = String(sql);
				calls.push({ sql: text, params: [...params] });
				if (text.includes('FROM employee_salary_timelines')) {
					return [[{ employee_id: 2, version: 1 }], undefined];
				}
				if (text.includes('SELECT id, joining_date, hire_date, isDelete')) {
					return [
						[
							{
								id: 2,
								joining_date: '2026-01-01',
								hire_date: null,
								isDelete: 0,
							},
						],
						undefined,
					];
				}
				if (text.includes('CONCAT_WS')) {
					return [
						[
							employee({
								id: 2,
								employee_id: 'EMP-2',
								name: 'Ravi Kumar',
							}),
						],
						undefined,
					];
				}
				if (text.includes('FROM employee_salary_profile')) {
					return [[profile({ id: 12, employee_id: 2 })], undefined];
				}
				if (text.includes('FROM salary_structures')) return [[], undefined];
				if (text.includes('FROM payroll_slips')) return [[], undefined];
				if (text.includes('FROM logged_activity_assignments'))
					return [[], undefined];
				throw new Error(`unexpected SQL: ${text.slice(0, 80)}`);
			},
		};

		const roster = await loadPayrollRunRoster(db, '2026-10', {
			employeeIds: [2],
			forUpdate: true,
		});

		expect(roster.members).toHaveLength(1);
		expect(roster.members[0]).toMatchObject({
			employee_id: 2,
			profile_source: 'employee_salary_profile',
			profile_id: 12,
			salary_issue: null,
		});

		const lockIndex = calls.findIndex((call) =>
			call.sql.includes('SELECT id, joining_date, hire_date, isDelete')
		);
		const employeeIndex = calls.findIndex((call) =>
			call.sql.includes('CONCAT_WS')
		);
		expect(lockIndex).toBe(0);
		expect(employeeIndex).toBeGreaterThan(lockIndex);
		expect(calls[lockIndex].params).toEqual([2]);
		expect(calls[lockIndex].sql).toContain('FOR UPDATE');
		const timelineCall = calls.find((call) =>
			call.sql.includes('FROM employee_salary_timelines')
		);
		expect(timelineCall?.sql).toContain('FOR UPDATE');
		expect(timelineCall?.params).toEqual([2]);
		expect(calls[employeeIndex].sql).toContain('FOR UPDATE');
		expect(calls[employeeIndex].params).toEqual([2]);
		const profileCall = calls.find((call) =>
			call.sql.includes('FROM employee_salary_profile')
		);
		expect(profileCall?.sql).toContain('FOR UPDATE');
		expect(profileCall?.params).toEqual([2]);
	});

	it('locks a stable all-population roster ascending from the candidate snapshot', async () => {
		const calls: Array<{
			sql: string;
			params: Array<string | number | boolean | null>;
		}> = [];
		const db: PayrollRunRosterDb = {
			execute: async (sql, params = []) => {
				const text = String(sql);
				calls.push({ sql: text, params: [...params] });
				if (
					text.includes('FROM employees') &&
					text.includes('ORDER BY id') &&
					!text.includes('CONCAT_WS') &&
					!text.includes('joining_date')
				) {
					// The plain candidate snapshot deliberately needs sorting.
					return [[{ id: 5 }, { id: 2 }], undefined];
				}
				if (text.includes('FROM employee_salary_timelines')) {
					return [
						[
							{ employee_id: 2, version: 0 },
							{ employee_id: 5, version: 2 },
						],
						undefined,
					];
				}
				if (text.includes('SELECT id, joining_date, hire_date, isDelete')) {
					return [
						[
							{ id: 2, joining_date: '2026-01-01', isDelete: 0 },
							{ id: 5, joining_date: '2026-01-01', isDelete: 0 },
						],
						undefined,
					];
				}
				if (text.includes('CONCAT_WS')) {
					return [
						[
							employee({
								id: 2,
								employee_id: 'EMP-2',
								name: 'Ravi Kumar',
							}),
							employee({
								id: 5,
								employee_id: 'EMP-5',
								name: 'Meera Nair',
							}),
						],
						undefined,
					];
				}
				if (text.includes('FROM employee_salary_profile')) {
					return [[], undefined];
				}
				if (text.includes('FROM salary_structures')) return [[], undefined];
				if (text.includes('FROM payroll_slips')) return [[], undefined];
				if (text.includes('FROM logged_activity_assignments'))
					return [[], undefined];
				throw new Error(`unexpected SQL: ${text.slice(0, 80)}`);
			},
		};

		await loadPayrollRunRoster(db, '2026-10', { forUpdate: true });

		const candidateIndex = calls.findIndex((call) =>
			call.sql.includes('ORDER BY id')
		);
		const lockIndex = calls.findIndex((call) =>
			call.sql.includes('SELECT id, joining_date, hire_date, isDelete')
		);
		expect(candidateIndex).toBe(0);
		expect(lockIndex).toBeGreaterThan(candidateIndex);
		// The snapshot is not itself locking; the sorted ids it returned are.
		expect(calls[candidateIndex].sql).not.toContain('FOR UPDATE');
		expect(calls[lockIndex].params).toEqual([2, 5]);
		const timelineCall = calls.find((call) =>
			call.sql.includes('FROM employee_salary_timelines')
		);
		expect(timelineCall?.params).toEqual([2, 5]);
		const employeeCall = calls.find((call) => call.sql.includes('CONCAT_WS'));
		expect(employeeCall?.params).toEqual([2, 5]);
		const profileCall = calls.find((call) =>
			call.sql.includes('FROM employee_salary_profile')
		);
		expect(profileCall?.params).toEqual([2, 5]);
	});

	it('scopes plain reads to the requested Employees without locking', async () => {
		const calls: Array<{
			sql: string;
			params: Array<string | number | boolean | null>;
		}> = [];
		const db: PayrollRunRosterDb = {
			execute: async (sql, params = []) => {
				const text = String(sql);
				calls.push({ sql: text, params: [...params] });
				if (text.includes('CONCAT_WS')) {
					return [
						[
							employee({
								id: 2,
								employee_id: 'EMP-2',
								name: 'Ravi Kumar',
							}),
						],
						undefined,
					];
				}
				if (text.includes('FROM employee_salary_profile')) {
					return [[profile({ id: 12, employee_id: 2 })], undefined];
				}
				if (text.includes('FROM salary_structures')) return [[], undefined];
				if (text.includes('FROM payroll_slips')) return [[], undefined];
				if (text.includes('FROM logged_activity_assignments'))
					return [[], undefined];
				throw new Error(`unexpected SQL: ${text.slice(0, 80)}`);
			},
		};

		const roster = await loadPayrollRunRoster(db, '2026-10', {
			employeeIds: [2],
		});

		expect(roster.members.map((member) => member.employee_id)).toEqual([2]);
		expect(calls.some((call) => call.sql.includes('FOR UPDATE'))).toBe(false);
		expect(
			calls.some((call) => call.sql.includes('employee_salary_timelines'))
		).toBe(false);
		const employeeCall = calls.find((call) => call.sql.includes('CONCAT_WS'));
		expect(employeeCall?.params).toEqual([2]);
		const slipCall = calls.find((call) =>
			call.sql.includes('FROM payroll_slips')
		);
		expect(slipCall?.params).toEqual(['2026-10-01', 2]);
		const assignmentCall = calls.find((call) =>
			call.sql.includes('FROM logged_activity_assignments')
		);
		expect(assignmentCall?.params).toEqual([2, 2]);
	});
});

describe('payroll run roster review (issue #506)', () => {
	it('derives the pay stream from Salary Type, never Employee Type', () => {
		expect(payrollRunPayStream('contract')).toBe('contract');
		expect(payrollRunPayStream('Contract')).toBe('contract');
		expect(payrollRunPayStream('monthly')).toBe('payroll');
		expect(payrollRunPayStream('hourly')).toBe('payroll');
		expect(payrollRunPayStream(null)).toBe('unresolved');
	});

	it('shows mixed streams, joining and leaving partial months in one whole-month review', () => {
		const built = build({
			employees: [
				employee({ id: 1, employee_id: 'EMP-1', name: 'Asha Rao' }),
				employee({
					id: 2,
					employee_id: 'EMP-2',
					name: 'Ravi Kumar',
					// Employee Type says Payroll; the contract Salary Type decides.
					employee_type: 'Payroll',
					joining_date: '2026-10-12',
				}),
				employee({
					id: 3,
					employee_id: 'EMP-3',
					name: 'Meera Nair',
					// Employee Type says Contract; the monthly Salary Type decides.
					employee_type: 'Contract',
					joining_date: '2020-01-01',
					exit_date: '2026-10-18',
					status: 'inactive',
				}),
			],
			canonical_profiles: [
				profile({ id: 10, employee_id: 1 }),
				profile({
					id: 20,
					employee_id: 2,
					salary_type: 'contract',
					effective_from: '2026-10-01',
				}),
				profile({ id: 30, employee_id: 3 }),
			],
		});

		const review = buildPayrollRunRosterReview(built, [1]);
		const byId = new Map(review.members.map((m) => [m.employee_id, m]));

		expect(review.stream_counts).toEqual({
			payroll: 2,
			contract: 1,
			unresolved: 0,
		});
		expect(review.partial_month_count).toBe(2);
		expect(byId.get(1)).toMatchObject({
			pay_stream: 'payroll',
			partial_month: false,
			joined_in_month: false,
			left_in_month: false,
			employment_start: '2026-01-05',
			has_slip: true,
			blockers: [],
		});
		expect(byId.get(2)).toMatchObject({
			pay_stream: 'contract',
			salary_type: 'contract',
			partial_month: true,
			joined_in_month: true,
			left_in_month: false,
			employment_start: '2026-10-12',
			has_slip: false,
		});
		expect(byId.get(3)).toMatchObject({
			pay_stream: 'payroll',
			partial_month: true,
			joined_in_month: false,
			left_in_month: true,
			employment_end: '2026-10-18',
		});
		// Ready members without a slip are named; the slipped member is not.
		expect(review.blockers.map((b) => `${b.name}:${b.code}`)).toEqual([
			'Ravi Kumar:missing_slip',
			'Meera Nair:missing_slip',
		]);
		expect(review.blockers[0].action).toMatch(/Generate a Payroll Slip/);
	});

	it('names missing and conflicting agreements with corrective actions across both streams', () => {
		const built = build({
			employees: [
				employee({ id: 1, employee_id: 'EMP-1', name: 'Asha Rao' }),
				employee({
					id: 2,
					employee_id: 'EMP-2',
					name: 'Kabir Shah',
					employee_type: 'Contract',
				}),
				employee({
					id: 3,
					employee_id: 'EMP-3',
					name: 'Tara Menon',
					employee_type: 'Contract',
				}),
			],
			canonical_profiles: [
				profile({ id: 10, employee_id: 1 }),
				profile({ id: 11, employee_id: 1, effective_from: '2026-04-01' }),
				profile({
					id: 30,
					employee_id: 3,
					salary_type: 'contract',
					effective_from: '2026-01-01',
				}),
			],
		});

		const review = buildPayrollRunRosterReview(built, []);
		const blockerFor = (name: string) =>
			review.blockers.filter((b) => b.name === name);

		expect(review.stream_counts).toEqual({
			payroll: 0,
			contract: 1,
			unresolved: 2,
		});
		// Ambiguous (Payroll-side) agreement: no stream is claimed, ids named.
		expect(blockerFor('Asha Rao')).toMatchObject([
			{
				code: 'salary_profile_ambiguous',
				pay_stream: 'unresolved',
			},
		]);
		expect(blockerFor('Asha Rao')[0].message).toContain('10, 11');
		expect(blockerFor('Asha Rao')[0].action).toMatch(/exactly one/);
		// Missing agreement: named, with the corrective action, never hidden
		// behind an Unresolved stream or the other stream's filter.
		expect(blockerFor('Kabir Shah')).toMatchObject([
			{ code: 'salary_profile_missing', pay_stream: 'unresolved' },
		]);
		expect(blockerFor('Kabir Shah')[0].action).toMatch(/Salary Profile/);
		expect(blockerFor('Kabir Shah')[0].action).toMatch(/2026-10-01/);
		// The ready Contract member appears in the same whole-month list.
		expect(blockerFor('Tara Menon')).toMatchObject([
			{ code: 'missing_slip', pay_stream: 'contract' },
		]);
	});

	it('names unpriced agreements by Salary Profile id with corrective actions', () => {
		const built = build({
			employees: [
				employee({ id: 1, employee_id: 'EMP-1', name: 'Asha Rao' }),
				employee({
					id: 2,
					employee_id: 'EMP-2',
					name: 'Ravi Kumar',
					employee_type: 'Contract',
				}),
			],
			canonical_profiles: [
				profile({
					id: 10,
					employee_id: 1,
					employer_cost: null,
					gross_salary: null,
					gross: null,
					pay_basis: null,
					monthly_earnings: null,
					hourly_wage: null,
				}),
				profile({
					id: 20,
					employee_id: 2,
					salary_type: 'contract',
					employer_cost: -1,
					monthly_earnings: null,
				}),
			],
		});

		const review = buildPayrollRunRosterReview(built, [1, 2]);

		expect(review.members[0]).toMatchObject({
			pay_stream: 'payroll',
			profile_id: 10,
		});
		// #514: payroll readiness names the missing explicit Pay Basis terms,
		// never the legacy CTC fields generation no longer consults.
		expect(review.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: 'Asha Rao',
					code: 'pay_basis_missing',
				}),
				expect.objectContaining({
					name: 'Ravi Kumar',
					code: 'monthly_earnings_missing',
					pay_stream: 'contract',
				}),
			])
		);
		expect(
			review.blockers.find((b) => b.code === 'pay_basis_missing')?.action
		).toContain('Salary Profile 10');
		expect(
			review.blockers.find((b) => b.code === 'monthly_earnings_missing')?.action
		).toContain('Salary Profile 20');
	});

	it('names employment-date problems with corrective actions and does not also demand a slip', () => {
		const missingDates = build({
			employees: [employee({ joining_date: null, hire_date: null })],
			canonical_profiles: [profile()],
		});
		const missingReview = buildPayrollRunRosterReview(missingDates, []);
		expect(missingReview.blockers.map((b) => b.code)).toEqual([
			'employment_dates_missing',
		]);
		expect(missingReview.blockers[0].action).toMatch(/joining/i);

		const inverted = build({
			employees: [
				employee({ joining_date: '2026-10-20', exit_date: '2026-10-01' }),
			],
			canonical_profiles: [profile()],
		});
		const invertedReview = buildPayrollRunRosterReview(inverted, []);
		expect(invertedReview.blockers.map((b) => b.code)).toContain(
			'employment_dates_invalid'
		);

		const workOutside = build({
			employees: [employee({ joining_date: '2026-10-10' })],
			canonical_profiles: [profile()],
			assignments: [assignment()],
		});
		const workReview = buildPayrollRunRosterReview(workOutside, []);
		expect(workReview.blockers.map((b) => b.code)).toContain(
			'work_outside_employment'
		);
		expect(workReview.blockers[0].action).toMatch(/Logged Hours/);
	});

	it('names the missing exit date on an inactive employee with a known start', () => {
		const roster = build({
			employees: [
				employee({
					status: 'inactive',
					joining_date: '2026-10-01',
					exit_date: null,
				}),
			],
			canonical_profiles: [profile()],
		});

		const review = buildPayrollRunRosterReview(roster, []);

		expect(review.blockers).toEqual([
			expect.objectContaining({
				code: 'employment_dates_missing',
				message: 'Employment end date is missing',
			}),
		]);
		expect(review.blockers[0].action).toMatch(/exit date/i);
	});

	it('reviews a frozen roster from the snapshot alone, preserving dates and streams', () => {
		const built = build({
			employees: [
				employee({ id: 1, employee_id: 'EMP-1', name: 'Asha Rao' }),
				employee({
					id: 2,
					employee_id: 'EMP-2',
					name: 'Ravi Kumar',
					employee_type: 'Contract',
					joining_date: '2026-10-12',
				}),
			],
			canonical_profiles: [
				profile({ id: 10, employee_id: 1 }),
				profile({
					id: 20,
					employee_id: 2,
					salary_type: 'contract',
					effective_from: '2026-10-01',
				}),
			],
		});
		const frozen = {
			run_id: 7,
			month: '2026-10-01',
			version: 2,
			frozen_at: '2026-11-01 09:00:00',
			members: freezePayrollRunMembers(built),
		};

		const review = buildFrozenPayrollRunRosterReview(frozen, [2]);
		const byId = new Map(review.members.map((m) => [m.employee_id, m]));

		expect(review.stream_counts).toEqual({
			payroll: 1,
			contract: 1,
			unresolved: 0,
		});
		expect(byId.get(2)).toMatchObject({
			name: 'Ravi Kumar',
			pay_stream: 'contract',
			salary_type: 'contract',
			profile_id: 20,
			employment_start: '2026-10-12',
			partial_month: true,
			joined_in_month: true,
			has_slip: true,
			blockers: [],
		});
		// Frozen review carries no mutable Salary Profile money.
		expect(byId.get(2)).not.toHaveProperty('salary_profile');
		expect(byId.get(1)?.blockers).toMatchObject([{ code: 'missing_slip' }]);

		// A later live roster that would exclude Ravi cannot rewrite history:
		// the frozen review is built only from the snapshot above.
		const liveLater = build({
			employees: [
				employee({
					id: 2,
					employee_id: 'EMP-2',
					name: 'Ravi Kumar',
					joining_date: '2026-11-03',
				}),
			],
			canonical_profiles: [
				profile({ id: 20, employee_id: 2, effective_from: '2026-10-01' }),
			],
		});
		expect(liveLater.members).toEqual([]);
		expect(buildFrozenPayrollRunRosterReview(frozen, [2]).members).toEqual(
			review.members
		);
	});
});
