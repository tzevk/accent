# src/server/project-work-reviews

**Scope:** persistence for Project Lead reviews of recorded Project work (#499). The pure status, month, note, and scope rules live in [src/lib/project-work-reviews.ts](../../../../../src/lib/project-work-reviews.ts).

## Purpose

A Project Lead may mark one Project + Employee + IST month as reviewed, correct the review, or withdraw it. The review is optional payroll evidence. It is never a payroll prerequisite, it carries no pay amount, Pay Basis, or Payroll Slip link, and the admin Timesheet report shows it beside the Employee without exposing pay.

## Entry points

| File                                                                                                | Role                                                                                                 |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| [db-schema.ts](../../../../../src/server/project-work-reviews/db-schema.ts)                            | Drizzle mapping for `project_work_reviews`.                                                          |
| [store.ts](../../../../../src/server/project-work-reviews/store.ts)                                    | Roster read, current-review read, and append-only version writes.                                     |
| [store.integration.test.ts](../../../../../src/server/project-work-reviews/store.integration.test.ts)  | Opt-in MariaDB proof of versioning, correction, withdrawal, and per-Project separation.              |

Callers:

- `GET/POST /api/projects/[id]/work-reviews` resolves the existing Project access and Lead policy, then reads or records a review.
- `GET /api/reports/timesheet-report` calls `readEmployeeProjectWorkReviews` beside the submitted Timesheet state. A failed review read is reported as unavailable, never as "not reviewed".

## Boundaries and decisions

- **One row per version.** `project_work_reviews` is append-only. `UNIQUE(project_id, employee_id, month, version)` is the version identity; the highest version is current. A correction or withdrawal inserts the next version, so the prior state stays stored history.
- **Status.** `reviewed` is the current Lead review. `withdrawn` records that the Lead removed the review; the earlier `reviewed` rows remain. A second withdrawal is refused because the current state is no longer `reviewed`.
- **Reviewer identity.** `reviewed_by` is the authenticated User Account and `reviewed_at` is the UTC time. The request body never chooses the reviewer.
- **Project scope.** The API requires the existing Project Lead role and the shared policy's editable `project_activity` section. Membership, a broad Update grant, or a global payroll grant cannot record a review. The evidence check also refuses an Employee + month with no recorded work on this Project.
- **Work source.** `readProjectWorkReviewRoster` reads effective `logged_activity_assignments.daily_entries` (historical Daily Activity Entries plus Work Period slices) and excludes attendance-derived hours. Recorded hours are context for the Lead, not a pay figure.
- **Version serialization.** The write locks the Project row before assigning the next version, so concurrent corrections cannot produce a duplicate version.
- **No payroll dependency.** No payroll reader or writer imports this module. Missing review rows cannot block draft creation, submission, or finalization.

## Verification

Focused Vitest covers the pure rules, the API contract, the review control, and the report payload. The MariaDB test runs only against the owned disposable database:

```sh
DEV_DB_NAME=accent_486_t499 DB_HOST=127.0.0.1 DB_PORT=33369 \
DEV_DB_USER=root DEV_DB_PASSWORD= \
PROJECT_WORK_REVIEW_DB_TEST=1 \
npm test -- src/server/project-work-reviews/store.integration.test.ts --run
```

The table is created by `drizzle/<timestamp>_project_work_reviews/migration.sql`; apply it with `npm run migrate` and inspect with `npm run migrate:status`.

## Related context

- [ADR-0039](../../../../../docs/adr/0039-payroll-uses-agreed-pay-bases.md) records Project Lead review as project-scoped optional evidence.
- [ADR-0034](../../../../../docs/adr/0034-project-membership-lead-policy-and-explicit-scopes.md) owns Project Lead and lead-policy scope.
- [Timesheet submission](../timesheet-submission/README.md) owns the monthly submitted Timesheet that payroll consumes.
- [Timesheet report](../../app/reports/timesheet-report/README.md) renders the review state beside the Employee.
