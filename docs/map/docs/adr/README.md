# docs/adr/

**Scope:** 40 architecture decision records under [`docs/adr/`](../../../../docs/adr/). Numbering runs 0001–0036 plus 0038–0041; 0037 is absent.

Decision records own accepted choices and their stated tradeoffs. They are not task status.
The current code can be ahead of or behind a record; [docs/README.md](../../../../docs/README.md) marks the ones known to be designs rather than shipped behavior.

## Reading a record

Start with the record that names the behavior you will change.
Each records the decision, alternatives considered, and consequences. Several carry dated amendments that supersede only the named statements.
The [glossary](../../../../GLOSSARY.md) owns vocabulary; an ADR assumes it rather than redefining it.

Only ADR-0036 uses a frontmatter `status` field. Other records, including ADR-0038, state status in prose.
Read the record's own status sentence before treating it as implemented.

## Payroll and attendance

| Record                                                                                                    | Current note                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [0001 Salary Profile canonical](../../../../docs/adr/0001-payroll-salary-profile-canonical.md)            | Legacy `salary_structures` stays a read-only fallback; 2026-10-06 update records schema drift and removed `EmployeesPageInner`.                                                                          |
| [0002 Leave overlaps report](../../../../docs/adr/0002-leave-overlaps-client-computed-report.md)          | Client-computed over the yearly leaves endpoint; no overlaps API.                                                                                                                                        |
| [0003 Employee utilization](../../../../docs/adr/0003-employee-utilization-formula-and-source.md)         | 2026-10-05 amendment supersedes roster, pro-rating, and pricing in the original addendum.                                                                                                                |
| [0004 Unified weekly off](../../../../docs/adr/0004-unified-weekly-off-rule.md)                           | One `isWeeklyOff` rule for attendance, leave, and reports.                                                                                                                                               |
| [0005 Sandwich leave](../../../../docs/adr/0005-sandwich-leave-warn-then-deduct.md)                       | Warn on submission, then deduct the bracketed days.                                                                                                                                                      |
| [0006 Payable OT gate](../../../../docs/adr/0006-payable-ot-gate-coexists-with-timesheet.md)              | Attendance pays OT only past two hours on the grid; since the 2026-12-13 amendment the gate is display-only for payroll — new slips price every minute past 480/day.                                        |
| [0007 Device punches](../../../../docs/adr/0007-device-punches-override-stored-times.md)                  | Device times override stored time on punch days; status stays human-authored.                                                                                                                            |
| [0008 Payroll run lock](../../../../docs/adr/0008-payroll-run-lock-and-route-tree.md)                     | Run lock and `/admin/payroll/*` route tree; 2026-11-09 amendment adds monthly eligibility and saved roster; 2026-12-13 amendment adds the locked stale-draft recheck at finalize.                          |
| [0009 Slip snapshot](../../../../docs/adr/0009-payroll-slip-figures-are-the-snapshot.md)                  | Readers show the slip's stored figures, not current profile figures; February PT is read as stored, never repriced to a flat ₹300 (#513).                                                                  |
| [0010 Logged-hours pay](../../../../docs/adr/0010-hours-logged-pay-basis.md)                              | Historical slips: CTC ÷ Basis Hours × Logged Hours. 2026-12-13 amendments price new monthly/hourly drafts, statutory amounts, tax evidence and paid corrections; its utilization-rate follow-up is closed by 0003's amendment. |
| [0015 Two punch-span implementations](../../../../docs/adr/0015-two-punch-span-implementations.md)        | Grid/Payable OT stay direction-gated; Time Present stays direction-agnostic. Do not merge them.                                                                                                          |
| [0027 Dashboard attendance cues](../../../../docs/adr/0027-dashboard-attendance-state-cues.md)            | Pinned accessibility values for the employee dashboard and project employee workspace.                                                                                                                   |
| [0028 Admin dashboard contract](../../../../docs/adr/0028-admin-dashboard-data-contract.md)               | One super-admin summary route on glossary metrics; old analytics routes are gone.                                                                                                                        |
| [0029 Attendance report In/Out](../../../../docs/adr/0029-attendance-report-in-out-first-last-punch.md)   | First and last punch from the presence walk, not the grid's derivation.                                                                                                                                  |
| [0030 Employee hub](../../../../docs/adr/0030-employee-hub-merges-pay-lists.md)                           | One employee list; 0036 moved salary editing to the payroll workspace.                                                                                                                                   |
| [0033 Presence silence](../../../../docs/adr/0033-presence-silence-counted-from-activity-evidence.md)     | Work Session staleness uses `last_active_seen`; later dashboard presentation sections supersede earlier ones.                                                                                            |
| [0036 Dated salary revisions](../../../../docs/adr/0036-effective-dated-salary-revisions.md)              | Accepted. The Salary Profiles workspace, commands, and migration are present in current source; production migration and deployment are not established.                                                 |
| [0038 Recorded Work Periods](../../../../docs/adr/0038-timesheets-use-recorded-work-periods.md)           | Accepted and present in current code (`work_periods`, `src/app/api/work-periods/route.ts`).                                                                                                             |
| [0039 Agreed Pay Bases](../../../../docs/adr/0039-payroll-uses-agreed-pay-bases.md)                       | Accepted design as amended 2026-12-13 (#503): delivered narrowed — whole-month finalization, HR time review, Payroll Adjustments; per-slip submission, submitted Timesheets and bank entry not adopted.        |
| [0040 Frappe payroll calculation](../../../../docs/adr/0040-frappe-payroll-calculation-on-accent-data.md) | Accepted as amended 2026-12-13 (#503): implemented #504–#515 on the preserved, writable Salary Profiles table (legacy table stays a read-only fallback); statutory filing files narrowed out. Frappe rules are learned from source in sibling `../frappe-review/`; no live-instance comparison is available. |
| [0041 Deputation billing, receipts and payouts](../../../../docs/adr/0041-separate-deputation-billing-receipts-and-payouts.md) | Accepted design; not implemented. One monthly run; separate client receipt, deputation payout and regular payroll payment. |


## Financial recognition and close

Records 0016–0026 define the company expenditure model. They share a versioned-command and journal contract; read them together rather than inventing a parallel rule. [0035](../../../../docs/adr/0035-proposal-pricing-uses-reviewed-cost-assumptions.md) is separate: an unimplemented Proposal pricing design that does not use that contract.

| Record                                                                                                               | Current note                                                                                |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [0016 Project Employee Cost](../../../../docs/adr/0016-project-employee-cost-from-recorded-payroll.md)               | Allocate recorded payroll employer cost by Logged Hours; freeze at payroll finalization.    |
| [0017 Incurred cost vs commitments](../../../../docs/adr/0017-project-incurred-cost-and-commitments-are-separate.md) | Supplier commitment is not another incurred-cost category.                                  |
| [0018 Direct cost recognition](../../../../docs/adr/0018-direct-cost-recognition-and-versioned-commands.md)          | `recognition_state` is separate from register `status`; every command is versioned.         |
| [0019 Approved cost budgets](../../../../docs/adr/0019-approved-cost-budgets.md)                                     | Budgets are their own table, compared only on matching project, currency, scope, and month. |
| [0020 Supplier invoices](../../../../docs/adr/0020-supplier-invoice-recognition-single-cost.md)                      | One liability is one cost; period slices total the invoice gross.                           |
| [0021 Petty cash](../../../../docs/adr/0021-petty-cash-funding-and-spending.md)                                      | Funding is one event; spending is one cost; a linked receipt settles, never duplicates.     |
| [0023 Outward cash](../../../../docs/adr/0023-outward-cash-paid-as-dated-movement.md)                                | Paid is dated supported movement, never a status.                                           |
| [0024 Closed month](../../../../docs/adr/0024-closed-financial-month-freezes-figures.md)                             | Close freezes one snapshot and refuses ordinary writes.                                     |
| [0025 Financial revisions](../../../../docs/adr/0025-financial-revision-corrects-closed-figures.md)                  | Corrections are versioned revisions; payroll targets use the allocation revision path.      |
| [0026 Excel export](../../../../docs/adr/0026-version-matched-expenditure-excel-export.md)                           | Five worksheets, same calculations as the report; missing stays missing.                    |

## Proposal pricing

| Record                                                                                                | Current note                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [0035 Proposal pricing](../../../../docs/adr/0035-proposal-pricing-uses-reviewed-cost-assumptions.md) | A separate, unimplemented design for reviewed cost assumptions and confidential pricing. It does not use the company-expenditure command and journal contract. |

## Security and access

| Record                                                                                            | Current note                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [0011 Session validation](../../../../docs/adr/0011-session-validation-in-proxy-and-handlers.md)  | Proxy validation plus per-handler guards. The standalone checker and its 2026-11-21 ESLint handoff are historical: current enforcement is the `accent/require-route-auth` Oxlint rule in root [`oxlint.config.ts`](../../../../oxlint.config.ts), documented under [authentication and security](../../../../CODING_STANDARDS.md#authentication-and-security). |
| [0012 Rich-text trust boundary](../../../../docs/adr/0012-rich-text-trust-boundary.md)            | Sanitize on write; keep a render-time sanitizer as the second layer.                                                                                                                                                                                                                                                                                           |
| [0013 Rate-limit identity and store](../../../../docs/adr/0013-rate-limit-identity-and-store.md)  | Platform IP plus validated session; auth/heavy counters live in MariaDB.                                                                                                                                                                                                                                                                                       |
| [0014 Public endpoint allowlist](../../../../docs/adr/0014-unauthenticated-endpoint-allowlist.md) | Six exact public endpoints plus static assets; no prefix matching.                                                                                                                                                                                                                                                                                             |
| [0022 Admin shell gate](../../../../docs/adr/0022-admin-shell-permission-gate.md)                 | The shell carries no data; APIs authorize each request. Updates add payroll readers.                                                                                                                                                                                                                                                                           |

## Leads and projects

| Record                                                                                                                | Current note                                                                                            |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| [0031 Legacy Lead review](../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md)                     | Unresolved facts stay review cases; one enquiry has one canonical Proposal.                             |
| [0032 Lead activity log and handoff](../../../../docs/adr/0032-lead-activity-log-and-conversion-handoff.md)           | One activity log, one stage vocabulary, one transactional handoff.                                      |
| [0034 Project membership and scopes](../../../../docs/adr/0034-project-membership-lead-policy-and-explicit-scopes.md) | Implemented in #410; the [design](../../../../docs/app/projects/permissions-design.md) owns the matrix. |

## Where records are used

- [Documentation index](../../../../docs/README.md) groups these records by product area and states known implementation status.
- [Coding standards](../../../../CODING_STANDARDS.md) carry the enforceable rules that cite records.
- [Verification map](../../../../docs/agents/verification-map.md) links the tests that prove several decisions.
- [Domain guide](../../../../docs/agents/domain.md) requires surfacing a contradiction with a record instead of silently overriding it.

## Traps

- Amendments supersede named statements only. 0003 changes the cost addendum; 0010's rate follow-up note is historical.
- 0022 is a living exception list. Each new admin section that renders the shell adds a paragraph and keeps the data boundary.
- 0026 names permissions as `canReadFinancialSources`; confirm the current helper before citing it.
- 0038's design and code are implemented; the source and migration are the proof.
