import { NextResponse } from 'next/server';
import { withTransaction } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { formatMonth } from '@/lib/format';
import { employmentIssueLabel } from '@/utils/payroll-calculator';
import {
	payrollPeriod,
	findPayrollRun,
	isRunLocked,
	findMonthSlips,
	summarizeSlipRows,
	salaryIssueOf,
	salaryIssueLabel,
	SALARY_ISSUE,
} from '@/app/api/payroll/_lib/payroll-run';
import {
	loadPayrollRunRoster,
	savePayrollRunRoster,
} from '@/lib/payroll-run-roster';
import { recordSalaryAgreementUse } from '@/lib/salary-profile-store';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';
import {
	PAYROLL_AUDIT_ACTION,
	PAYROLL_AUDIT_ENTITY,
	recordPayrollAudit,
} from '@/app/api/payroll/_lib/payroll-audit';
import { freezeMonthAllocations } from '@/lib/company-expenditure';
import { isFrappePayrollSlip } from '@/lib/payroll';
import { R } from '@/lib/money';
import {
	discoverPayrollGenerationCandidates,
	resolvePayrollGenerationActivation,
} from '@/server/payroll/generation-wiring';
import { readPayrollSlipProvenanceBySlipId } from '@/server/payroll/slip-provenance';

/** "Asha Rao (EMP011), Ravi Kumar (EMP012)" — the people a refusal names. */
const nameList = (employees) =>
	employees
		.map((employee) => `${employee.name} (${employee.employee_code})`)
		.join(', ');

const countLabel = (count, one, many) => `${count} ${count === 1 ? one : many}`;

/** Last calendar day of the period's month, as `YYYY-MM-DD`. */
const monthEndDay = (period) => {
	const lastDay = new Date(
		Date.UTC(period.year, period.monthNumber, 0)
	).getUTCDate();
	return `${period.month.slice(0, 7)}-${String(lastDay).padStart(2, '0')}`;
};

/**
 * The month's slips with the recorded source and identity columns the
 * activated evidence check reads. The shared `findMonthSlips` selects only
 * money and payment columns, which is enough for the run summary but cannot
 * say who priced a slip.
 */
const findActivatedMonthSlips = async (db, month) => {
	const [slips] = await db.execute(
		`SELECT ps.id, ps.employee_id, ps.payment_status, ps.payment_date,
              ps.payment_reference, ps.gross, ps.total_earnings,
              ps.total_deductions, ps.net_pay, ps.pt,
              ps.salary_profile_id, ps.salary_profile_source, ps.salary_type,
              ps.total_employer_contributions, ps.employer_cost,
              e.employee_id AS employee_code,
              CONCAT(e.first_name, ' ', e.last_name) AS name
       FROM payroll_slips ps
       LEFT JOIN employees e ON e.id = ps.employee_id
      WHERE ps.month = ?
      ORDER BY ps.id`,
		[month]
	);
	return slips;
};

/** Why an activated-period slip cannot be finalized, as a sentence fragment. */
const PROVENANCE_PROBLEM = {
	not_frappe_priced: 'it was not priced by the Frappe calculation',
	provenance_missing: 'no Payroll Slip provenance is recorded for it',
	provenance_invalid: 'its recorded provenance could not be verified',
	provenance_mismatch:
		'its recorded provenance disagrees with its stored figures or agreement',
};

/**
 * Whether one activated-period slip carries verifiable Frappe evidence: the
 * recorded `payroll_agreements` source, a readable provenance row for this
 * Employee and month naming that same agreement, and stored totals that
 * still agree with the provenance totals the calculation recorded. Reads
 * only — a slip whose evidence cannot be verified blocks finalization by
 * name rather than being repriced or silently trusted.
 */
const assessFrappeSlip = async (db, slip, month) => {
	if (!isFrappePayrollSlip(slip)) {
		return { valid: false, reason: 'not_frappe_priced' };
	}
	let stored;
	try {
		stored = await readPayrollSlipProvenanceBySlipId(db, Number(slip.id));
	} catch {
		return { valid: false, reason: 'provenance_invalid' };
	}
	if (!stored) return { valid: false, reason: 'provenance_missing' };
	const totals = stored.payload?.totals;
	const agrees =
		!!totals &&
		stored.employeeId === Number(slip.employee_id) &&
		stored.month === month &&
		stored.agreement.agreementId === Number(slip.salary_profile_id) &&
		R(slip.total_earnings).eq(R(totals.grossPay)) &&
		R(slip.total_deductions).eq(R(totals.totalDeductions)) &&
		R(slip.net_pay).eq(R(totals.netPay)) &&
		R(slip.total_employer_contributions).eq(
			R(totals.employerContributionTotal)
		) &&
		R(slip.employer_cost).eq(R(totals.periodCtc));
	if (!agrees) return { valid: false, reason: 'provenance_mismatch' };
	return { valid: true, agreementId: stored.agreement.agreementId };
};

/**
 * The validated roster saved for an activated month: every candidate whose
 * slip carries verifiable Frappe provenance (`eligible`), including
 * agreement-only employees with no legacy Salary Profile. Provenance is the
 * reviewed Payroll Agreement that priced the slip (`payroll_agreements` +
 * agreement id); identity, employment dates and the profile anchor date come
 * from the locked legacy roster row when one exists, and the salary type is
 * the stream the slip recorded. The frozen snapshot stores provenance only —
 * never agreement money — exactly as it does for legacy profiles.
 */
const activatedRosterMembers = (roster, eligible, provenMembers, period) => {
	const rosterByEmployeeId = new Map(
		roster.members.map((member) => [Number(member.employee_id), member])
	);
	return eligible.map((member) => {
		const evidence = provenMembers.get(Number(member.employee_id));
		const rosterMember = rosterByEmployeeId.get(Number(member.employee_id));
		return {
			employee_id: member.employee_id,
			employee_code: member.employee_code,
			name: member.name,
			employee_type: rosterMember?.employee_type ?? null,
			employment_start: rosterMember?.employment_start ?? null,
			employment_end: rosterMember?.employment_end ?? null,
			profile_date: rosterMember?.profile_date ?? period.month,
			salary_profile: rosterMember?.salary_profile ?? null,
			profile_source: 'payroll_agreements',
			profile_id: evidence?.agreementId ?? null,
			salary_type:
				evidence?.slip?.salary_type ??
				member.salary_type ??
				rosterMember?.salary_type ??
				'monthly',
			salary_issue: null,
			salary_conflict_ids: [],
			salary_ctc_source: rosterMember?.salary_ctc_source ?? 'none',
			issue: null,
		};
	});
};

/**
 * POST - Finalize the month's Payroll Run, locking the month.
 *
 * Body: { month: 'YYYY-MM-01' }
 *
 * Finalizing flips the run from `draft` to `finalized` and records the
 * headcount and money totals of its Payroll Slips. From then on Generate
 * refuses to (re)create slips for the month.
 *
 * Completeness is checked against the shared monthly roster:
 *  - employment-date issues that make a person's month ambiguous,
 *  - employees without a Salary Profile for the month,
 *  - competing Salary Profiles that make the month's salary ambiguous,
 *  - a Salary Profile with no usable explicit/legacy monthly CTC,
 *  - eligible employees with no Payroll Slip,
 *  - slips belonging to nobody the roster expects.
 * Every gap is named; none of them is silently dropped.
 *
 * The whole write is one transaction holding `SELECT ... FOR UPDATE` on the
 * run row, then the shared sorted Employee locks and current salary reads, so
 * concurrent Generate/Finalize/Reopen and salary commands for the same month
 * or Employee serialise. After the guarded `draft → finalized` transition the
 * validated roster is saved, every slip's employer-cost allocation is frozen,
 * and durable source-qualified finalization use is recorded for each frozen
 * member — all in the same transaction. A failure in any of those writes rolls
 * the run transition, roster, allocations and use evidence back; freezing is a
 * postcondition of finalizing, never a prerequisite.
 *
 * Completeness separates employment-date review from salary readiness: a
 * missing covering agreement, competing covering agreements and an agreement
 * with no usable CTC are distinct refusals and are never reported as an
 * employment-date problem.
 *
 * Activated periods (#501, ADR-0040 — at/after the configured Frappe start
 * month with covering calculation settings) replace the Salary Profile gate:
 * membership is the generation candidate population (legacy roster plus
 * reviewed-agreement-only employees), and every slip must carry verifiable
 * Payroll Slip provenance agreeing with its stored figures. A legacy
 * Salary Profile gap does not block such a month, a legacy-priced slip
 * never finalizes in it, every validated candidate — agreement-only
 * included — is saved to the frozen snapshot with `payroll_agreements`
 * provenance, and finalization use is recorded for the Payroll
 * Agreement that priced each slip. Blocked activation settings fail closed
 * with no legacy fallback.
 */
export async function POST(request) {
	// RBAC check
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.UPDATE
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	try {
		const { month } = await request.json();
		const period = payrollPeriod(month);

		if (!period) {
			return NextResponse.json(
				{ success: false, error: 'Month is required (format: YYYY-MM-01)' },
				{ status: 400 }
			);
		}

		const finalizedBy = authResult.user?.id ?? null;

		const outcome = await withTransaction(
			async (db) => {
				const run = await findPayrollRun(db, period, { forUpdate: true });
				if (!run) {
					return {
						status: 404,
						body: {
							success: false,
							error: `No Payroll Run exists for ${formatMonth(
								month
							)}. Generate Payroll Slips for the month first.`,
						},
					};
				}

				if (isRunLocked(run)) {
					return {
						status: 409,
						body: {
							success: false,
							error: `The Payroll Run for ${formatMonth(
								month
							)} is already finalized.`,
						},
					};
				}

				// Activation gate (#501, ADR-0040): a period at/after the configured
				// Frappe start month finalizes against the reviewed-agreement
				// candidate population and each slip's recorded provenance, never
				// against legacy Salary Profiles or legacy-priced slips. Blocked
				// settings fail closed here too — an activated period never falls
				// back to the legacy path below. No activation keeps that legacy
				// completeness gate exactly as before.
				const activation = await resolvePayrollGenerationActivation(
					db,
					period.month
				);
				if (activation.kind === 'blocked') {
					return {
						status: 409,
						body: {
							success: false,
							error: `Cannot finalize ${formatMonth(month)}: ${activation.message}`,
							calculation_settings_blocked: {
								code: activation.code,
								message: activation.message,
							},
							missing_employees: [],
							employees_without_profiles: [],
							employees_with_ambiguous_salaries: [],
							employees_with_unpriced_salaries: [],
							employees_needing_review: [],
							slips_outside_roster: [],
							slips_without_provenance: [],
						},
					};
				}
				const activated = activation.kind === 'found';

				// The run row lock is held; this takes the sorted Employee locks and
				// re-reads current terms under them, so a salary correction either
				// commits before this roster read or waits for the use evidence below.
				const roster = await loadPayrollRunRoster(db, period.month, {
					forUpdate: true,
				});
				const members = roster.members;

				// Completeness classification. Legacy months keep the roster gate
				// below exactly as before; activated months classify the generation
				// candidate population against slip provenance instead (see the
				// activation paragraph above), so a reviewed Payroll Agreement —
				// not a legacy Salary Profile — decides who can be paid.
				let review;
				let withoutProfiles = [];
				let ambiguousSalaries = [];
				let unpricedSalaries = [];
				let eligible;
				let slips;
				let missing = [];
				let unexpected;
				let slipsWithoutProvenance = [];
				// Activated only: employee_id -> { slip, agreementId } for every
				// candidate whose slip carries verifiable Frappe provenance.
				const provenMembers = new Map();

				if (activated) {
					// The same candidate population generation priced, read without
					// locks: this transaction already holds the run row lock and
					// the sorted Employee locks from the roster load above.
					const candidates = await discoverPayrollGenerationCandidates(db, {
						month: period.month,
						start: period.month,
						end: monthEndDay(period),
						scopeIds: null,
						lock: false,
					});
					slips = await findActivatedMonthSlips(db, period.month);
					const asMember = (candidate) => ({
						employee_id: candidate.employeeId,
						employee_code: candidate.employeeCode ?? `#${candidate.employeeId}`,
						name: candidate.name || `Employee ${candidate.employeeId}`,
						issue: candidate.employmentIssue,
						salary_type: candidate.salaryType ?? null,
					});
					review = candidates
						.filter((candidate) => candidate.employmentIssue)
						.map(asMember);
					const priced = candidates.filter(
						(candidate) => !candidate.employmentIssue
					);
					const slipsByEmployee = new Map(
						slips.map((slip) => [Number(slip.employee_id), slip])
					);
					eligible = [];
					for (const candidate of priced) {
						const slip = slipsByEmployee.get(candidate.employeeId);
						if (!slip) {
							missing.push(asMember(candidate));
							continue;
						}
						const evidence = await assessFrappeSlip(db, slip, period.month);
						if (!evidence.valid) {
							slipsWithoutProvenance.push({
								slip,
								employee_id: candidate.employeeId,
								employee_code:
									candidate.employeeCode ?? slip.employee_code ?? null,
								name: candidate.name || slip.name || null,
								reason: evidence.reason,
							});
							continue;
						}
						provenMembers.set(candidate.employeeId, {
							slip,
							agreementId: evidence.agreementId,
						});
						eligible.push(asMember(candidate));
					}
					const candidateIds = new Set(
						candidates.map((candidate) => candidate.employeeId)
					);
					unexpected = slips.filter(
						(slip) => !candidateIds.has(Number(slip.employee_id))
					);
				} else {
					// Employment-date review: an inactive employee with a known start and
					// no exit, a missing/inverted start, or work/slip evidence outside the
					// employment window. Never silently omitted and never guessed at.
					review = members.filter((member) => member.issue);
					const salaryReady = members.filter((member) => !member.issue);
					// Ordinary missing salary: no covering canonical/legacy agreement. A
					// Payroll/Contract employee with no agreement, or month work with no
					// agreement, cannot be priced at all.
					withoutProfiles = salaryReady.filter(
						(member) => salaryIssueOf(member) === SALARY_ISSUE.MISSING_PROFILE
					);
					// Competing covering agreements: no row is chosen, so nothing prices.
					// This is not an employment-date problem.
					ambiguousSalaries = salaryReady.filter(
						(member) => salaryIssueOf(member) === SALARY_ISSUE.AMBIGUOUS_PROFILE
					);
					// A covering agreement whose explicit/legacy CTC is missing or invalid.
					unpricedSalaries = salaryReady.filter((member) => {
						const issue = salaryIssueOf(member);
						return (
							issue === SALARY_ISSUE.MISSING_CTC ||
							issue === SALARY_ISSUE.INVALID_CTC
						);
					});
					eligible = salaryReady.filter(
						(member) => salaryIssueOf(member) === null
					);

					slips = await findMonthSlips(db, period.month);
					const slipEmployeeIds = new Set(
						slips.map((slip) => Number(slip.employee_id))
					);
					missing = eligible.filter(
						(member) => !slipEmployeeIds.has(Number(member.employee_id))
					);
					const rosterEmployeeIds = new Set(
						members.map((member) => Number(member.employee_id))
					);
					unexpected = slips.filter(
						(slip) => !rosterEmployeeIds.has(Number(slip.employee_id))
					);
				}

				if (
					eligible.length === 0 ||
					review.length > 0 ||
					withoutProfiles.length > 0 ||
					ambiguousSalaries.length > 0 ||
					unpricedSalaries.length > 0 ||
					missing.length > 0 ||
					slipsWithoutProvenance.length > 0 ||
					unexpected.length > 0
				) {
					const problems = [];
					if (eligible.length === 0) {
						problems.push(
							activated
								? `no employees are eligible for payroll in ${formatMonth(
										month
									)} — every candidate is missing a reviewed Payroll Agreement, a verifiable Frappe Payroll Slip, or resolved employment dates before locking an empty Payroll Run`
								: `no employees are eligible for payroll in ${formatMonth(
										month
									)} — add a Salary Profile, resolve ambiguous salary history, or correct employment dates before locking an empty Payroll Run`
						);
					}
					if (missing.length > 0) {
						problems.push(
							`${countLabel(
								missing.length,
								'employee has',
								'employees have'
							)} no Payroll Slip — ${nameList(missing)}`
						);
					}
					if (withoutProfiles.length > 0) {
						problems.push(
							`${countLabel(
								withoutProfiles.length,
								'employee has',
								'employees have'
							)} no Salary Profile for the month and cannot be paid — ${nameList(
								withoutProfiles
							)}`
						);
					}
					if (ambiguousSalaries.length > 0) {
						problems.push(
							`${countLabel(
								ambiguousSalaries.length,
								'employee has',
								'employees have'
							)} overlapping Salary Profiles for the month and cannot be priced — ${ambiguousSalaries
								.map(
									(member) =>
										`${member.name} (${member.employee_code}): agreement ids ${
											(member.salary_conflict_ids ?? []).join(', ') || 'unknown'
										}`
								)
								.join(', ')}`
						);
					}
					if (unpricedSalaries.length > 0) {
						problems.push(
							`${countLabel(
								unpricedSalaries.length,
								'employee has',
								'employees have'
							)} a Salary Profile without a usable monthly CTC — ${unpricedSalaries
								.map(
									(member) =>
										`${member.name} (${member.employee_code}): ${salaryIssueLabel(
											salaryIssueOf(member)
										)}`
								)
								.join(', ')}`
						);
					}
					if (review.length > 0) {
						problems.push(
							`${countLabel(
								review.length,
								'employee needs',
								'employees need'
							)} employment-date review — ${review
								.map(
									(member) =>
										`${member.name} (${
											member.employee_code
										}): ${employmentIssueLabel(member.issue)}`
								)
								.join(', ')}`
						);
					}
					if (unexpected.length > 0) {
						problems.push(
							`${countLabel(
								unexpected.length,
								'Payroll Slip belongs',
								'Payroll Slips belong'
							)} to no expected member for the month — ${unexpected
								.map(
									(slip) =>
										`${slip.name || `Employee #${slip.employee_id}`} (${
											slip.employee_code || `#${slip.employee_id}`
										})`
								)
								.join(', ')}`
						);
					}
					if (slipsWithoutProvenance.length > 0) {
						problems.push(
							`${countLabel(
								slipsWithoutProvenance.length,
								'Payroll Slip has',
								'Payroll Slips have'
							)} no verifiable Frappe provenance — ${slipsWithoutProvenance
								.map(
									(entry) =>
										`${entry.name || `Employee #${entry.employee_id}`} (${
											entry.employee_code || `#${entry.employee_id}`
										}): ${PROVENANCE_PROBLEM[entry.reason] ?? entry.reason}`
								)
								.join(
									', '
								)}; post-activation months finalize only slips priced from a reviewed Payroll Agreement`
						);
					}

					return {
						status: 409,
						body: {
							success: false,
							error: `Cannot finalize ${formatMonth(
								month
							)}: ${problems.join('; ')}`,
							missing_employees: missing.map((member) => ({
								employee_id: member.employee_id,
								employee_code: member.employee_code,
								name: member.name,
							})),
							employees_without_profiles: withoutProfiles.map((member) => ({
								employee_id: member.employee_id,
								employee_code: member.employee_code,
								employee_type: member.employee_type,
								name: member.name,
							})),
							employees_with_ambiguous_salaries: ambiguousSalaries.map(
								(member) => ({
									employee_id: member.employee_id,
									employee_code: member.employee_code,
									name: member.name,
									conflict_ids: [...(member.salary_conflict_ids ?? [])],
								})
							),
							employees_with_unpriced_salaries: unpricedSalaries.map(
								(member) => ({
									employee_id: member.employee_id,
									employee_code: member.employee_code,
									name: member.name,
									reason: salaryIssueOf(member),
								})
							),
							employees_needing_review: review.map((member) => ({
								employee_id: member.employee_id,
								employee_code: member.employee_code,
								name: member.name,
								review_reason: member.issue,
							})),
							slips_outside_roster: unexpected.map((slip) => ({
								slip_id: slip.id,
								employee_id: slip.employee_id,
								employee_code: slip.employee_code ?? null,
								name: slip.name ?? null,
							})),
							slips_without_provenance: slipsWithoutProvenance.map((entry) => ({
								slip_id: entry.slip.id,
								employee_id: entry.employee_id,
								employee_code: entry.employee_code ?? null,
								name: entry.name ?? null,
								reason: entry.reason,
							})),
							...(activated
								? { calculation_source: 'frappe_payroll_agreements' }
								: {}),
						},
					};
				}

				// The slips read above are the rows signed off; summarize those exact
				// rows rather than re-reading and risking a different set.
				const summary = summarizeSlipRows(slips, period.month);

				// The roster that will be persisted. Activated months save every
				// validated (proven) candidate, agreement-only included; legacy
				// months save the validated roster itself. The gate above has
				// already proven slips and eligible members are the same set, so
				// the finalized headcount must equal the persisted roster size —
				// checked here and again against the stored snapshot below.
				const rosterToSave = activated
					? {
							...roster,
							members: activatedRosterMembers(
								roster,
								eligible,
								provenMembers,
								period
							),
						}
					: roster;
				if (rosterToSave.members.length !== slips.length) {
					throw new Error(
						`Payroll Run ${run.id} validated roster holds ${rosterToSave.members.length} members for ${slips.length} Payroll Slips — refusing to finalize mismatched counts`
					);
				}

				// `AND status = 'draft'` makes the transition atomic: if a concurrent
				// request finalized this run first, this matches no row and we report the
				// conflict instead of overwriting its finalized_by/at and totals.
				const [result] = await db.execute(
					`UPDATE payroll_runs
          SET status = 'finalized',
              finalized_by = ?,
              finalized_at = NOW(),
              total_employees = ?,
              total_gross = ?,
              total_deductions = ?,
              total_net_pay = ?,
              total_employer_contribution = ?
        WHERE id = ? AND status = 'draft'`,
					[
						finalizedBy,
						summary.headcount,
						summary.total_gross,
						summary.total_deductions,
						summary.total_net_pay,
						summary.total_employer_contribution,
						run.id,
					]
				);

				if (result.affectedRows === 0) {
					return {
						status: 409,
						body: {
							success: false,
							error: `The Payroll Run for ${formatMonth(
								period.month
							)} was finalized by another request.`,
						},
					};
				}

				// Persist the full validated expected set (not just the people who
				// happened to have slips) and freeze the recorded employer-cost
				// allocation of every Payroll Slip. Both are postconditions: either
				// failure throws and rolls back the run transition too. In an
				// activated month every proven candidate is saved, agreement-only
				// members with `payroll_agreements` provenance (see
				// `activatedRosterMembers`).
				const frozenRoster = await savePayrollRunRoster(
					db,
					run.id,
					rosterToSave,
					finalizedBy
				);
				if (frozenRoster.members.length !== rosterToSave.members.length) {
					throw new Error(
						`Payroll Run ${run.id} roster snapshot holds ${frozenRoster.members.length} members but ${rosterToSave.members.length} were validated — refusing to finalize mismatched counts`
					);
				}
				const freeze = await freezeMonthAllocations(
					db,
					period.month,
					finalizedBy
				);

				// Durable, source-qualified use for every frozen member, in ascending
				// Employee id (the roster loader already holds those locks): a later
				// salary correction must see that this month was finalized from these
				// terms, even after these slips are deleted or the run is reopened.
				// Any failure here rolls the status, snapshot and allocations back too.
				if (activated) {
					// Source-qualified finalization use for the Payroll Agreement
					// that priced each proven slip, ascending Employee id. Generation
					// already recorded `payroll_generation` use for the same
					// identity, so this stays idempotent there; it never records
					// legacy Salary Profile use for a Frappe-priced member.
					const proven = [...provenMembers.entries()]
						.map(([employeeId, evidence]) => ({
							employeeId,
							agreementId: evidence.agreementId,
							slipId: evidence.slip.id,
						}))
						.sort((left, right) => left.employeeId - right.employeeId);
					for (const entry of proven) {
						await recordSalaryAgreementUse(db, {
							employeeId: entry.employeeId,
							agreementId: entry.agreementId,
							agreementSource: 'payroll_agreements',
							month: period.month,
							evidence: 'payroll_finalization',
							evidenceContext: {
								payroll_run_id: run.id,
								roster_version: frozenRoster.version,
								slip_id: entry.slipId,
							},
							actorId: finalizedBy,
						});
					}
				} else {
					const frozenMembers = [...frozenRoster.members].sort(
						(left, right) => left.employee_id - right.employee_id
					);
					for (const member of frozenMembers) {
						await recordSalaryAgreementUse(db, {
							employeeId: member.employee_id,
							agreementId: member.profile_id,
							agreementSource: member.profile_source,
							month: period.month,
							evidence: 'payroll_finalization',
							evidenceContext: {
								payroll_run_id: run.id,
								roster_version: frozenRoster.version,
							},
							actorId: finalizedBy,
						});
					}
				}

				// The month is now locked, so who locked it and on what numbers is the
				// entry a dispute starts from.
				await recordPayrollAudit(db, {
					entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_RUN,
					entityId: run.id,
					action: PAYROLL_AUDIT_ACTION.FINALIZE,
					payrollRunId: run.id,
					month: period.monthNumber,
					year: period.year,
					performedBy: finalizedBy,
					oldValues: { status: 'draft' },
					newValues: {
						status: 'finalized',
						roster_version: frozenRoster.version,
						total_employees: summary.headcount,
						total_gross: summary.total_gross,
						total_deductions: summary.total_deductions,
						total_net_pay: summary.total_net_pay,
						total_employer_contribution: summary.total_employer_contribution,
						...(activated
							? { calculation_source: 'frappe_payroll_agreements' }
							: {}),
					},
				});

				return {
					status: 200,
					body: {
						success: true,
						message: `Payroll Run for ${formatMonth(month)} finalized — ${summary.headcount} employees locked`,
						data: {
							...run,
							status: 'finalized',
							finalized_by: finalizedBy,
							total_employees: summary.headcount,
							total_gross: summary.total_gross,
							total_deductions: summary.total_deductions,
							total_net_pay: summary.total_net_pay,
							total_employer_contribution: summary.total_employer_contribution,
							roster_version: frozenRoster.version,
							...(activated
								? { calculation_source: 'frappe_payroll_agreements' }
								: {}),
							employee_allocations: freeze.allocations,
							employee_allocation_total: freeze.total,
						},
					},
				};
			},
			{ isolation: SALARY_WRITE_ISOLATION }
		);

		return NextResponse.json(outcome.body, { status: outcome.status });
	} catch (error) {
		console.error('POST /api/payroll/runs/finalize error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to finalize the Payroll Run',
				details: error.message,
			},
			{ status: 500 }
		);
	}
}
