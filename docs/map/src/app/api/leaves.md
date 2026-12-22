# src/app/api/ — leave

**Scope:** leave applications, approval and withdrawal, balance summaries, and request previews under `src/app/api/leaves`.

Leave writes touch three systems: the application row, attendance rows, and the yearly balance ledger. Shared helpers own that three-part write; the routes own validation, authorization, transaction boundaries, and response codes.

## Entry points

| Route                           | Source                                                                          | Contract                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `GET/POST /api/leaves`          | [leaves/route.ts](../../../../../src/app/api/leaves/route.ts)                   | Lists own or team applications; creates a pending request for the caller's linked Employee. |
| `PATCH/DELETE /api/leaves/[id]` | [leaves/[id]/route.ts](../../../../../src/app/api/leaves/[id]/route.ts)         | Reviewer transitions with `expected_status`; owner withdrawal or `leaves:delete` removal.   |
| `GET /api/leaves/balances`      | [leaves/balances/route.ts](../../../../../src/app/api/leaves/balances/route.ts) | Current user's per-type and aggregate balance for a year.                                   |
| `GET /api/leaves/preview`       | [leaves/preview/route.ts](../../../../../src/app/api/leaves/preview/route.ts)   | Server-owned billable duration and exact Sandwich dates for a proposed range.               |

`GET/PUT/PATCH /api/leaves/allowances` ([leaves/allowances/route.ts](../../../../../src/app/api/leaves/allowances/route.ts)) requires `leaves:update`. GET lists Employee totals for a Leave Year, PUT sets one Employee's Paid and Earned totals, and PATCH changes the yearly Paid Leave default.

## Listing and scope

GET requires effective `leaves:read`. A caller with both `leaves:read` and `leaves:approve` defaults to team scope; everyone else defaults to their own rows. `scope=team` without approve returns 403. `scope=mine` is always allowed to a reader.

`status` accepts `pending`, `approved`, `rejected`, or `live` (pending plus approved). `order=reviewed` lists decided rows by `reviewed_at` and id, not `created_at`. `limit` is capped at 200; the query reads one extra row to return `has_more`.

## Creation

POST requires `leaves:create`. It takes `leave_type_id`, dates, optional boolean `half_day`, a non-empty `reason`, and `sandwich_acknowledged_dates`. Half-day applies only to one date. The calendar span must be positive and at most `MAX_LEAVE_RANGE_DAYS` (365).

Inside `READ COMMITTED`, the route:

1. Locks and re-reads the caller's `users` row, so a cached Employee link cannot go stale.
2. Rejects a missing, deleted, inactive, vendor, or non-employee account with `employee_link_required`.
3. Resolves the leave type, accepts only Paid Leave (`PL`) and Earned Leave (`EL`), and takes the shared Employee mutex.
4. Checks overlapping applications.
5. Loads active holidays and derives `duration_days` and Sandwich dates.
6. Requires the submitted acknowledgement to match the derived date set exactly.
7. Inserts a pending application with that exact date array.

A range containing only Weekly Offs or Holidays previews as zero but POST rejects it with `no_billable_days`. A missing or mismatched acknowledgement returns `sandwich_acknowledgment_required` with the derived dates and count in `data`. Overlap conflict codes pass through unchanged.

After commit, the route writes an activity log and notifies approvers. Notification failure is caught by the notification helper; the leave row stays committed.

## Review and withdrawal

PATCH requires `leaves:approve` and a valid `expected_status`. `status` may be `approved`, `rejected`, or `pending`. Rejection requires review notes. `sandwich_acknowledged_dates` is optional, but when supplied it must match the recomputed dates exactly.

The transaction resolves the Employee, takes the same mutex, re-reads the application `FOR UPDATE`, checks the Employee link did not change, and enforces `expected_status`. Approval recomputes the billable calendar and Sandwich dates from the current holiday set. A legacy row with persisted acknowledgement is accepted only when it matches exactly; otherwise the reviewer must confirm current dates.

Approval calls `applyApprovedLeave`, which writes attendance and debits balances. Reopening or rejecting an approved request calls `revertApprovedLeave`. Both paths reconcile Sandwich attendance and refresh summaries. The final UPDATE includes `status = expected_status`; zero affected rows is a 409, so a concurrent review is never overwritten.

DELETE uses the session user, not `ensurePermission`. The owner may withdraw a pending request. A super admin or `leaves:delete` holder may remove any status. An approved request is reversed first. Legacy rows without an Employee link can be withdrawn only while pending; approval, reversal, or deletion of an approved legacy row returns `employee_link_required`. `expected_status` is optional on DELETE and enforced when present.

## Balances and preview

`leaves/balances` requires `leaves:read`, delegates to [src/server/leaves/balances.ts](../../../../../src/server/leaves/balances.ts), and returns Paid and Earned Leave with total, used, and remaining figures. The year is a Leave Year (April to March, named by its first year) and defaults to the current one in IST.

`leaves/preview` requires `leaves:create` or `leaves:approve`. It validates dates, the 365-day cap, and half-day shape, then returns `duration_days`, `sandwich_dates`, and `unpaid_days`. It intentionally allows a zero-billable preview so the form can explain why submission will fail.

`leave_type_id` estimates unpaid days for the caller's own linked Employee; `application_id` does the same for a stored application and requires `leaves:approve`. The selectors are mutually exclusive and must be positive integers. A missing Employee link or a balance `LeaveConflict` returns `unpaid_days: null` so the date preview still works; an unknown or deleted application is 404.

## Decisions and traps

[ADR-0002](../../../../../docs/adr/0002-leave-overlaps-client-computed-report.md) records the overlap approach; [ADR-0005](../../../../../docs/adr/0005-sandwich-leave-warn-then-deduct.md) owns warn-then-deduct Sandwich behavior. The shared three-system write is documented at the top of [src/utils/leave-helpers.ts](../../../../../src/utils/leave-helpers.ts). Callers own the transaction and mutex; helpers must not open nested transactions.

The create path locks the users row before the Employee mutex. Keep that order consistent with attendance and other leave writers to avoid deadlocks.

Dates are calendar keys (`YYYY-MM-DD`), never host-local timestamps. Holiday lookups and Sandwich bracketing are delegated to shared helpers. Do not recompute them in a route.

`applied_paid_days` and `applied_unpaid_days` are filled only on approval. A pending or reopened row returns `null` for both. The list projection omits `written_attendance`, which is the internal audit snapshot.

## Proof

[leave collection tests](../../../../../src/app/api/leaves/route.test.ts) cover default scope, team denial, live/reviewed queries, has-more, linked-Employee creation, half-day, no-billable days, exact acknowledgement, overlap, and authorization pass-through. [leave item tests](../../../../../src/app/api/leaves/[id]/route.test.ts) cover expected-status, approval, legacy acknowledgement, reversal, stale writes, and delete ownership. Tests mock the database and shared helpers.

## Related context

- [Attendance](attendance.md) owns grid protection and summary refresh.
- [People](people.md) owns Employee links and account deactivation.
- [Identity](identity.md) owns session identity and cache invalidation.
- [Existing verification coverage](../../../../agents/verification-map.md) locates runtime proof.
