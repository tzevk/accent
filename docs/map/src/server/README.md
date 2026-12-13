# src/server

**Scope:** server-side domain modules under `src/server/`, called by API routes and server components. This guide covers the shared execution model; each folder guide covers its files.

The server layer holds domain rules, SQL, and transaction boundaries. Routes authenticate and authorize a request, then call these modules. The modules do not render UI and do not own HTTP responses.

## Entry points and callers

| Folder                                       | Responsibility                                                                                                                      | Main callers                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| [leads](leads/README.md)                     | Lead CRUD, queues, activity log, lifecycle, corrections, conversion, legacy review                                                  | `src/app/api/leads/**`, Lead pages                            |
| [leaves](leaves/README.md)                   | Attendance summary, leave balances, manual Sandwich reconciliation                                                                  | `src/app/api/attendance`, `src/app/api/leaves/**`             |
| [proposals](proposals/README.md)             | Proposal Quotation draft and revision persistence                                                                                   | `src/app/api/proposals/**`                                    |
| [reports](reports/README.md)                 | Lead Audit report sections, evidence, and workbook                                                                                  | `src/app/api/reports/lead-audit/**`, report page              |
| [users](users/README.md)                     | Permission-editor write and audit                                                                                                   | `src/app/api/users/**`                                        |
| [work-periods](work-periods/README.md)       | Work Period commands, persistence, and delete archive                                                                               | `src/app/api/work-periods`                                    |
| [payroll-time](payroll-time/README.md)       | Payroll day-minutes loader, HR time-review classification and confirmations                                                         | `src/app/api/payroll/time-review`, Timesheet Report           |
| [payroll-monthly](payroll-monthly/README.md) | Monthly earnings preview: payable days and prorated explicit components                                                             | `src/app/api/payroll/monthly-preview`, admin payroll page     |
| [payroll-drafts](payroll-drafts/README.md)   | Draft generation seam: previews + overtime/allowances/recoveries/statutory into slip fields and snapshot v1; stale-draft comparison | `src/utils/payroll-calculator.js`, payroll readiness/finalize |

## Boundaries and ownership

- Routes own authentication and route-level authorization. Callers pass the authenticated actor id; request bodies never choose the actor.
- Each module owns its transaction rules. `dbConnect()` returns a shared-pool `mysql2` connection; the module releases it in `finally`.
- Some helpers accept a caller connection. They never release it. `getLeadReviewState`, `getLeadProposalProgress`, and the legacy-review refresh helpers follow this pattern.
- The Lead Audit report is the exception to write-oriented work. It opens one read-only, repeatable-read snapshot for every section.
- Store modules may require a caller-owned transaction. Work Periods and manual Sandwich code do this to avoid nested transactions.
- Some existing reads accept `(isDelete = 0 OR isDelete IS NULL)` as a compatibility check. New work follows the soft-delete invariant in [CODING_STANDARDS.md](../../../../CODING_STANDARDS.md#database-and-data-invariants).

## Schema boundaries

Most modules issue hand-written SQL. The Drizzle files are partial mappings for specific queries, not schema sources.

| File                                     | What it maps                                       |
| ---------------------------------------- | -------------------------------------------------- |
| `src/server/leads/db-schema.ts`          | `leads` and `lead_activities` only                 |
| `src/server/proposals/db-schema.ts`      | `proposals`, quotation drafts, quotation revisions |
| `src/server/payroll-time/db-schema.ts`   | `payroll_time_reviews` only                        |
| `src/server/payroll-drafts/db-schema.ts` | `payroll_tax_openings` only                        |

The two payroll mappings are live writes, not just mappings: tax-opening upserts (`payroll-drafts/index.ts`) and time-review confirmations/clears (`payroll-time/reviews.ts`) go through Drizzle over the caller's shared-pool connection.

The `payroll_slips.calculation_snapshot` column (#510) is authored by its forward migration and written by hand SQL in `payroll-calculator.js`; it has no Drizzle mapping here.

The Proposal comment says forward migrations author the database. The Lead comment says the file is not a full description. Neither file is a schema source. Follow [CODING_STANDARDS.md](../../../../CODING_STANDARDS.md) and [local database operations](../../../../docs/agents/local-database.md#database-authoring-and-migrations). The payroll-time mapping follows the Proposal pattern.

## Related context

- [Lead activities and conversion decision](../../../../docs/adr/0032-lead-activity-log-and-conversion-handoff.md)
- [Legacy Lead review and one canonical Proposal](../../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md)
- [Work Periods decision](../../../../docs/adr/0038-timesheets-use-recorded-work-periods.md)
- [Payroll time review decision](../../../../docs/adr/0040-frappe-payroll-calculation-on-accent-data.md)
- [Sandwich leave decision](../../../../docs/adr/0005-sandwich-leave-warn-then-deduct.md)
- [Rich-text trust boundary](../../../../docs/adr/0012-rich-text-trust-boundary.md)
- [Coding standards](../../../../CODING_STANDARDS.md)
