# src/server/timesheets

**Scope:** recorded Work Period evidence, versioned Timesheet submissions, and the submitted Payable Hours read used by payroll calculation.

## Entry points

| File                                                                            | Responsibility                                                                                                     |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| [evidence.ts](../../../../../src/server/timesheets/evidence.ts)                 | One-read evidence snapshot, revision hash, and Payable Hours derivation from recorded intervals and legacy entries |
| [submissions.ts](../../../../../src/server/timesheets/submissions.ts)           | Versioned submission storage, preview, and the `readSubmittedTimesheet` calculator seam                            |
| [evidence.test.ts](../../../../../src/server/timesheets/evidence.test.ts)       | Month clipping, legacy-entry filtering, and explicit-zero evidence                                                 |
| [submissions.test.ts](../../../../../src/server/timesheets/submissions.test.ts) | Submitted zero, missing, and unavailable seam results                                                              |

Callers are `GET`/`POST /api/me/timesheet` (My Timesheet submission) and `GET /api/reports/timesheet-report` (admin summary). The payroll calculator reads through `readSubmittedTimesheet`; it does not query the submissions table directly.

## Evidence boundary

- Canonical Work Periods come from `work_periods` by recorded `employee_id`, never from the `work_period_entries` projection or the capped report grid. An interval contributes only its elapsed share inside the IST month. Work Periods on Cancelled assignments are excluded, matching the report's assignment filter.
- Historical duration-only entries come from `user_activity_assignments.daily_entries` for the same Employee attribution the report uses (recorded `employee_id`, or the linked account when blank), excluding Cancelled assignments. Only in-month entries enter the evidence, normalised to their `YYYY-MM-DD` day. Both sources are read in one statement.
- The evidence JSON is hashed with SHA-256 into the revision the client echoes back on submit. Payable Hours are derived with the Decimal money helpers and stored at nine decimal places. The grid's daily cap and attendance fallback never enter this figure.

## Submission boundary

- Each submission is a new versioned row in `employee_timesheet_submissions` (`drizzle/20261211045936_submitted_timesheet_evidence`). Later work edits never rewrite a stored version; resubmitting changed evidence appends the next version.
- `submitTimesheet` runs in one READ COMMITTED transaction under the Employee lock, the submitting user's row lock, and locks on the Employee's legacy assignments (legacy edits do not take the Employee lock). It re-reads the evidence and refuses a stale revision instead of recording different hours than the employee reviewed.
- `readSubmittedTimesheet` returns a discriminated result: `submitted` (including an explicit zero), `missing` (no row), or `unavailable` (read failure or stored evidence that does not re-verify). It never falls back to live Logged Hours. A caller-supplied connection keeps the read inside the caller's transaction.

## Related context

- [Work Periods](../work-periods/README.md) own the canonical intervals and the Employee lock.
- [Timesheets use recorded Work Periods](../../../../../docs/adr/0038-timesheets-use-recorded-work-periods.md) governs the evidence sources.
- [Timesheet report](../../app/reports/timesheet-report/README.md) owns the monthly grid, the live Logged Hours figure, and the summary presentation.
