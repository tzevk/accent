# e2e/fixtures

**Scope:** disposable database starting states and independent readers used by the specs. These modules seed prerequisites; they do not drive the browser. Cleanup belongs to the same module that created each row.

## Identity primitives

| File                                                        | Owns                                                 | Important constraint                                                                                                                                  |
| ----------------------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| [hooks.ts](../../../../e2e/fixtures/hooks.ts)               | Pre-app shared `admin` role with only `payroll:read` | Refuses to modify an incompatible existing role; deletes its own role only when no user references it                                                 |
| [journey-user.ts](../../../../e2e/fixtures/journey-user.ts) | Ordinary user, namespaced custom role, sessions      | Custom roles have `NULL` hierarchy so no default grants appear; `{ admin: true }` reuses the hook role and puts requested grants directly on the user |

Every identity gets a namespaced username, an `@e2e.invalid` email, and a random 24-byte hex password hashed through `scripts/leads-integration/support.ts`. Cleanup removes sessions, then the user, then a role this call created. A partial seed removes itself before rethrowing.

## Seeds by domain

### Money and payroll

| File                                                                      | Starting state                                                                                                               | Cleanup anchor                                                                  |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [cash-voucher.ts](../../../../e2e/fixtures/cash-voucher.ts)               | Admin-role user plus one payee employee; authored rupees, paise and amount in words                                          | Vouchers by `created_by`, then funding mirror and cost links, employee and user |
| [expense-recognition.ts](../../../../e2e/fixtures/expense-recognition.ts) | Direct-cost identity for `2021-03`; petty-cash identity plus voucher, funding row and funding/mirror links for `2022-06`     | Owned expense/voucher ids and actor; links and journal first                    |
| [financial-close.ts](../../../../e2e/fixtures/financial-close.ts)         | Recognized cost in reserved 2015 months, optional close snapshot and settlement                                              | Cost UID, close UID, settlement ids and reviewer                                |
| [procurement.ts](../../../../e2e/fixtures/procurement.ts)                 | Approved gross supplier order; recognized or draft supplier invoice with cost link and journal                               | Order UID; invoice and cost UID                                                 |
| [project-budget.ts](../../../../e2e/fixtures/project-budget.ts)           | Project and recognized cost in `2019-08`; budget/report operator                                                             | Project id, expense id, operator                                                |
| [salary-profiles.ts](../../../../e2e/fixtures/salary-profiles.ts)         | Editor and reader roles, four employees (no profile, contract, zero, used) with explicit Pay Basis terms, one free run month | Roles only when owned; users, employees, run, salary rows                       |
| [payroll-generation.ts](../../../../e2e/fixtures/payroll-generation.ts)   | Payroll operator plus monthly/hourly/CTC-only employees with explicit terms and valid attendance + project time in 2042–2044 | Slips, uses, audits, time rows, profiles, employees, run, operator              |
| [payroll-operations.ts](../../../../e2e/fixtures/payroll-operations.ts)   | Draft/finalized run or paid self-service slip in 2036–2041, excluding February                                               | Run, slip, employee, profile, roster, allocations, audits                       |
| [payroll-review.ts](../../../../e2e/fixtures/payroll-review.ts)           | Draft 31-day-month run and one recorded slip; current attendance differs from the snapshot                                   | Slip, attendance, profile, employee, user, run; shared role only when seeded    |
| [report-data.ts](../../../../e2e/fixtures/report-data.ts)                 | Utilization employee/projects in `2033-05`/`2033-06`; sales register customers, invoices and receipt                         | Employee, projects and assignments; company, invoice and payment ids            |
| [sales-workflows.ts](../../../../e2e/fixtures/sales-workflows.ts)         | Company and sent invoice with real `line_items`; cleanup helpers for UI invoices, receipts and payment issues                | Captured ids plus unique client, transaction id or payee                        |
| [quotation.ts](../../../../e2e/fixtures/quotation.ts)                     | One company and a namespaced quotation number; documented amounts                                                            | Quotation id or unique number, then company                                     |
| [proposal-quotation.ts](../../../../e2e/fixtures/proposal-quotation.ts)   | DRAFT Proposal and complete version-1 quotation draft                                                                        | Proposal id; drafts, revisions, annexures and follow-ups first                  |

Money values are authored literals, never read back from the calculator under test. Salary windows are `2032–2035`; payroll operations use `2036–2041` and exclude February because the app charges flat ₹300 PT there. Payroll review uses 31-day months in `2026–2031`. These windows reduce collisions; group isolation is what makes them safe.

### People and time

| File                                                                          | Starting state                                                                                                                                                                                             | Cleanup anchor                                                                    |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [attendance.ts](../../../../e2e/fixtures/attendance.ts)                       | Active Mumbai Payroll employee with attendance rows and raw punches in one month; holiday helpers                                                                                                          | Employee id; punches, attendance, summary, then employee                          |
| [employee-time.ts](../../../../e2e/fixtures/employee-time.ts)                 | Linked employees, projects, team membership and assignments; self/report/work-period variants                                                                                                              | Owned assignments, projects, catalog rows, employees, users                       |
| [project-manhours.ts](../../../../e2e/fixtures/project-manhours.ts)           | Viewer, Employee and External Team Member workers, three exact-total Projects, plus a busy earlier year with 40 non-zero, zero-hour and soft-deleted Projects; authored Work Periods with their projection | Owned Work Periods, assignments, Projects, employees, vendors, identities         |
| [external-team-members.ts](../../../../e2e/fixtures/external-team-members.ts) | Vendor, active vendor-linked User Account, internal lead, employee, and reporter identities, and a Project with an activity catalog; contention helpers for an External Team Member and readback helpers   | Owned Work Periods, assignments, projects, catalog rows, vendor, employees, users |
| [leave-workflows.ts](../../../../e2e/fixtures/leave-workflows.ts)             | Applicant/approver pair, linked employee, 2031 PL balance and optional pending application                                                                                                                 | Employee attendance/summary/leaves, applications, notifications, holidays, users  |
| [profile-dashboard.ts](../../../../e2e/fixtures/profile-dashboard.ts)         | `users:update` profile identity; separate employee-linked dashboard with three Present days, one app-entry day and leave                                                                                   | Attendance, leave, activity logs, user, employee                                  |

[attendance.ts](../../../../e2e/fixtures/attendance.ts) validates that every date and punch falls inside the fixture month and normalizes `HH:MM` to MySQL `TIME`. [employee-time.ts](../../../../e2e/fixtures/employee-time.ts) waits for a finished minute of the IST day before choosing a self-service period; it uses 09:00–10:30 normally and 00:00–00:01 near midnight.

[project-manhours.ts](../../../../e2e/fixtures/project-manhours.ts) authors 6.25 Employee hours plus 2.25 External Team Member hours in one month, so #536 can reconcile that 8.50 cell. Its separate earlier year has enough non-zero rows to scroll, and 32 long-named ones to fill several printed pages, zero-hour Projects for the toggle (#535), and a soft-deleted Project the API must exclude. `seedProjectManhoursDeniedFixture` creates only the unauthorized identity: report data is database-wide, so a second full seed beside the matrix journey would corrupt its totals.

### Commercial, collaboration and administration

| File                                                                      | Starting state                                                                            | Cleanup anchor                                              |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| [company-vendor.ts](../../../../e2e/fixtures/company-vendor.ts)           | Creator identities and authored drafts; rows are created in the browser                   | Exact namespaced name, then id, then user                   |
| [lead-conversion.ts](../../../../e2e/fixtures/lead-conversion.ts)         | Five-grant Lead owner and one Qualified Lead with no Proposal                             | Lead id; conversions, history, proposals, Lead              |
| [lead-work.ts](../../../../e2e/fixtures/lead-work.ts)                     | Creation identity with no Lead; work identity plus a New-stage Lead                       | Namespaced company; Lead-owned rows                         |
| [project-workspace.ts](../../../../e2e/fixtures/project-workspace.ts)     | Company/project/team variants and a convertible Proposal                                  | Project or Proposal id, company, users                      |
| [project-lead-policy.ts](../../../../e2e/fixtures/project-lead-policy.ts) | Snapshot of the single global policy plus actor, lead and project                         | Restores policy only when the actor owns the latest write   |
| [collaboration.ts](../../../../e2e/fixtures/collaboration.ts)             | Two messaging users; monitored employee with today's presence/stats; one permission audit | Conversation members; user ids; audit id                    |
| [service-workflows.ts](../../../../e2e/fixtures/service-workflows.ts)     | Ticket department/role, routed tickets, comments/outbox, work logs                        | Ticket ids with title fallback; department id; work-log ids |
| [desk-work.ts](../../../../e2e/fixtures/desk-work.ts)                     | Task owner; ledger identity with income/expense rows and a receipt attachment             | Tasks by owner; transactions by id                          |
| [user-administration.ts](../../../../e2e/fixtures/user-administration.ts) | Non-super-admin actor, role-less target, optional employee and editable role              | Browser-created ids, employee link, target, role, actor     |

## Cleanup contract

- `dispose()`/`cleanup()` runs in `finally`; most helpers are idempotent.
- Created rows are tracked by primary key; fallback lookups use fixture-specific names or numbers. The base namespace identifies the run and worker, so helpers add distinguishing suffixes where needed.
- Foreign-key order is explicit: links and journal rows before costs, conversions before Leads, sessions before users, roles only when unreferenced.
- A failed seed removes what it created, then rethrows; cleanup failure is appended instead of masking the original error.
- The harness drops the disposable database afterward. That is a final backstop, not a reason to leave rows behind.

## Traps

- MariaDB may return JSON columns parsed or as text. Readers accept both before asserting shape.
- `DECIMAL` values arrive as strings, and the shared connection uses `dateStrings: true`.
- The invoice create route does not populate `created_by`; cleanup bounds by the unique client name.
- Project authority comes from stored `project_team` membership. An explicit `projects:read` scope is used only where no team exists yet.
- The global policy row is not owned by its fixture; restoring by actor ownership prevents clobbering another save.
- Do not seed operational data, shared sessions, super admins or production records.

## Related context

- [Canonical browser journey rules](../../../../e2e/README.md)
- [e2e root map](../README.md)
- [Spec inventory](../specs/README.md)
- [Support modules](../support/README.md)
