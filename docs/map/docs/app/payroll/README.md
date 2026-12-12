# docs/app/payroll/

**Scope:** payroll operations, the Salary Profiles workspace, its migration, and research into replacing payroll.

The [operator guide](../../../../../docs/app/payroll/operator-guide.md) is the current operating document. The design, specification, and rollout records describe the Salary Profiles change. The research notes compare external payroll systems; none is an accepted decision.

## Read in this order

| Document                                                                                            | Status and use                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Payroll operator guide](../../../../../docs/app/payroll/operator-guide.md)                         | Current workflow: pay formula, prerequisites, run lifecycle, Salary Profiles workspace, permissions, exports, and a symptoms table. Names source files for each concern.                               |
| [Salary Profiles workspace design](../../../../../docs/app/payroll/salary-profiles-design.md)       | Approved 2026-11-15. Interaction and data boundaries, not the day-to-day procedure.                                                                                                                    |
| [Salary Profiles specification](../../../../../docs/app/payroll/salary-profiles-spec.md)            | Implementation contract: user stories, command lifecycle, reader rules, migration and test decisions. The problem statement describes the pre-implementation gap.                                      |
| [Salary Profiles migration and rollout](../../../../../docs/app/payroll/salary-profiles-rollout.md) | The only database cutover procedure. Backfill sources, review CLI, cutover order, isolation rule, rollback limits.                                                                                     |
| [Salary system recovery plan](../../../../../docs/app/payroll/salary-system-recovery-plan.md)       | **Proposed**, 2026-11-17. Evaluated a separate Frappe HR instance; that direction is superseded by ADR-0039/ADR-0040 (Accent-native rules). It does not supersede the ADRs or change runtime behavior. |

## Current behavior

- A month from the selected agreed-pay cutover uses reviewed agreed terms: monthly pay is Agreed Monthly Gross prorated for the employment window and confirmed unpaid leave; hourly pay is Agreed Hourly Wage × submitted Payable Hours. Earlier months keep `Hourly Rate × Logged Hours` with `CTC ÷ Basis Hours` ([ADR-0010](../../../../../docs/adr/0010-hours-logged-pay-basis.md), [ADR-0039](../../../../../docs/adr/0039-payroll-uses-agreed-pay-bases.md)).
- A Payroll Slip is its recorded snapshot. Salary edits never regenerate or reprice it ([ADR-0009](../../../../../docs/adr/0009-payroll-slip-figures-are-the-snapshot.md)).
- One run covers the month across both streams. Submission is per slip with named unsubmitted failures; a complete run saves the validated roster and freezes each submitted slip's allocation. Reopen is super-admin-only, blocked while any slip is paid, and releases Additional Salary reservations before removing slips. A paid slip is corrected only through a later month's Additional Salary line.
- `employee_salary_profile` is canonical; `salary_structures` is a read-only period fallback ([ADR-0001](../../../../../docs/adr/0001-payroll-salary-profile-canonical.md)).
- Salary changes use dated revisions and pre-use corrections under a permanent payroll-use ledger ([ADR-0036](../../../../../docs/adr/0036-effective-dated-salary-revisions.md)).
- The operator guide's status banner is historical: it predates the Salary Profiles workspace now present in source (`src/components/salary-profiles/`, the salary commands, the admin routes, and `drizzle/history/20261115140000_salary_profile_revisions.ts`). Production deployment remains unverified.
- No repository evidence establishes whether the production migration or deployment ran. The rollout document explicitly claims none was performed or authorized.

## Boundaries and decisions

- The operator guide owns routes, permissions, run actions, and the company-sheet contract. Do not restate them in feature docs.
- The rollout guide owns schema changes, the conservative backfill, `scripts/payroll/salary-use-backfill.ts`, and the explicit READ COMMITTED salary-write protocol in `src/lib/salary-write-isolation.ts`.
- [ADR-0022](../../../../../docs/adr/0022-admin-shell-permission-gate.md) explains why the admin shell admits a payroll-only reader without carrying salary data.
- The recovery plan keeps old slips and audit evidence read-only and requires one approved source per employee-month. It is input to a future decision, not a replacement decision.

## Workarounds and traps

- `npm run migrate` is the only local apply route. Production uses `npm run migrate:prod -- --through 20261115140000_salary_profile_revisions.ts` only after target selection. The rollout has no supported batch-down; recovery uses a verified backup.
- The review CLI refuses non-loopback and production-like targets by design. Auditing production requires a disposable copy, not a weakened guard.
- The CLI documentation says Node 24 while the repository engines say Node 26. Follow the repository runtime for application work; treat the CLI note as dated.
- The `--through` value is the original `.ts` filename, the stable manifest ID, not a folder timestamp.
- A NULL legacy `gross_salary` means unset, not zero. A down migration would collapse that distinction.
- Frappe is a source-only reference, not a local runtime. WSL and the local bench were removed; no Frappe instance runs on this workstation. Read sibling checkouts in `../frappe-review/` beside the repo root (`frappe/`, `erpnext/`, `hrms/`, `india-payroll/`) to learn rules for Accent-native implementation (ADR-0039, ADR-0040). Those checkouts are current `version-16` tips (hrms 16.60.3, india-payroll 16.3.0), slightly newer than the deep dive cites (hrms 16.60.0, india-payroll 16.2.0): confirm file and line locally before quoting.
- The local pilot is historical 2026-11-20 bench evidence: no filing, no real data, and not reproducible locally. The deep dive records no runtime. Neither note is validation.
- The peer-systems note deliberately finds no evidence that peers use Accent's hours-based formula. Do not cite it as industry validation.

## Related context

- [ADR index](../../adr/README.md) lists payroll, security, and financial decisions with current notes.
- [Documentation index](../../../../../docs/README.md) groups the published guides and flags implementation status.
- [Company expenditure implementation](../../../../../docs/app/reports/company-expenditure-implementation.md) consumes payroll cost and allocations.
- [Repository map](../../../README.md) locates payroll code and API handlers.
