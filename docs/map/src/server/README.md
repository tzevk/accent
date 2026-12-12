# src/server

**Scope:** server-side domain modules under `src/server/`, called by API routes and server components. This guide covers the shared execution model; each folder guide covers its files.

The server layer holds domain rules, SQL, and transaction boundaries. Routes authenticate and authorize a request, then call these modules. The modules do not render UI and do not own HTTP responses.

## Entry points and callers

| Folder                                                             | Responsibility                                                                                                                                                                                                                                                                                                             | Main callers                                                                                          |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [leads](leads/README.md)                                           | Lead CRUD, queues, activity log, lifecycle, corrections, conversion, legacy review                                                                                                                                                                                                                                         | `src/app/api/leads/**`, Lead pages                                                                    |
| [leaves](leaves/README.md)                                         | Attendance summary, leave balances, manual Sandwich reconciliation                                                                                                                                                                                                                                                         | `src/app/api/attendance`, `src/app/api/leaves/**`                                                     |
| [payroll](payroll/README.md)                                       | Pure Frappe-style component calculation, effective-dated settings resolution/record/list, India Payroll contributions/tax, statutory file formatting, durable slip-provenance recording, the Accent evidence input adapter, the read-only preview composition service, and the caller-transaction draft-generation adapter | `src/app/api/payroll/calculation-settings` (settings only); the pure modules have no route caller yet |
| [proposals](proposals/README.md)                                   | Proposal Quotation draft and revision persistence                                                                                                                                                                                                                                                                          | `src/app/api/proposals/**`                                                                            |
| [reports](reports/README.md)                                       | Lead Audit report sections, evidence, and workbook                                                                                                                                                                                                                                                                         | `src/app/api/reports/lead-audit/**`, report page                                                      |
| [timesheets](timesheets/README.md)                                 | Recorded Work Period evidence and versioned Timesheet submissions                                                                                                                                                                                                                                                          | `src/app/api/me/timesheet`, Timesheet Report                                                          |
| [users](users/README.md)                                           | Permission-editor write and audit                                                                                                                                                                                                                                                                                          | `src/app/api/users/**`                                                                                |
| [work-periods](work-periods/README.md)                             | Work Period commands, persistence, and delete archive                                                                                                                                                                                                                                                                      | `src/app/api/work-periods`                                                                            |
| [payroll-statutory-evidence](payroll-statutory-evidence/README.md) | Dated reviewed India statutory company settings, employee eligibility, and opening figures for the statutory pipeline reader                                                                                                                                                                                               | `src/app/api/payroll/salary-profile/statutory-evidence`                                               |
| [payroll-agreements](payroll-agreements/README.md)                 | Copy previous Salary Profiles as unreviewed agreements, review terms, and resolve the effective reviewed agreement                                                                                                                                         | `src/app/api/payroll/salary-profile/agreements`                                                       |
| [payroll-corrections](payroll-corrections/README.md)   | Payroll Correction recording and Additional Salary reservation/application         | `src/app/api/payroll/corrections`, slip draft/submit/reopen, slip listing           |
| [project-work-reviews](project-work-reviews/README.md) | Project Lead review versions and Project-scoped work evidence                      | `src/app/api/projects/[id]/work-reviews`, Timesheet report readers                  |
| [timesheet-submission](timesheet-submission/README.md) | Monthly Timesheet submission lifecycle readers and the payrolled transition over the one stored table (writes go through `src/server/timesheets/submissions.ts`) | `src/app/api/me/timesheet`, `src/app/api/reports/timesheet-report`, payroll readers |

## Boundaries and ownership

- Routes own authentication and route-level authorization. Callers pass the authenticated actor id; request bodies never choose the actor.
- Each module owns its transaction rules. `dbConnect()` returns a shared-pool `mysql2` connection; the module releases it in `finally`.
- Some helpers accept a caller connection. They never release it. `getLeadReviewState`, `getLeadProposalProgress`, and the legacy-review refresh helpers follow this pattern.
- The Lead Audit report is the exception to write-oriented work. It opens one read-only, repeatable-read snapshot for every section.
- Store modules may require a caller-owned transaction. Work Periods and manual Sandwich code do this to avoid nested transactions.
- Some existing reads accept `(isDelete = 0 OR isDelete IS NULL)` as a compatibility check. New work follows the soft-delete invariant in [CODING_STANDARDS.md](../../../../CODING_STANDARDS.md#database-and-data-invariants).

## Schema boundaries

Most modules issue hand-written SQL. The Drizzle files are partial mappings for specific queries, not schema sources.

| File                                                 | What it maps                                       |
| ---------------------------------------------------- | -------------------------------------------------- |
| `src/server/leads/db-schema.ts`                      | `leads` and `lead_activities` only                 |
| `src/server/proposals/db-schema.ts`                  | `proposals`, quotation drafts, quotation revisions |
| `src/server/payroll-agreements/db-schema.ts`         | `payroll_agreements` only                          |
| `src/server/payroll-statutory-evidence/db-schema.ts` | The three statutory evidence tables only           |
| `src/server/payroll-corrections/db-schema.ts`  | correction, Additional Salary, and slip-adjustment tables |
| `src/server/project-work-reviews/db-schema.ts` | `project_work_reviews`                                    |
| `src/server/timesheet-submission/db-schema.ts` | `employee_timesheet_submissions`                          |

The Proposal comment says forward migrations author the database. The Lead comment says the file is not a full description. Neither file is a schema source. Follow [CODING_STANDARDS.md](../../../../CODING_STANDARDS.md) and [local database operations](../../../../docs/agents/local-database.md#database-authoring-and-migrations).

## Related context

- [Lead activities and conversion decision](../../../../docs/adr/0032-lead-activity-log-and-conversion-handoff.md)
- [Legacy Lead review and one canonical Proposal](../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md)
- [Work Periods decision](../../../../docs/adr/0038-timesheets-use-recorded-work-periods.md)
- [Sandwich leave decision](../../../../docs/adr/0005-sandwich-leave-warn-then-deduct.md)
- [Rich-text trust boundary](../../../../docs/adr/0012-rich-text-trust-boundary.md)
- [Coding standards](../../../../CODING_STANDARDS.md)
