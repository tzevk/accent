# src/app/api/ — attendance

**Scope:** Employee attendance grids, monthly attendance aggregates, attendance summaries, the Smart Office punch webhook, the per-user dashboard attendance projection, and the page-close beacon under `src/app/api/attendance`, `src/app/api/users/[id]/attendance`, and `src/app/api/work-sessions/close`.

Attendance is the meeting point of authored grid rows, device punches, approved leave, and daily app activity. The routes keep those sources separate, then overlay them at read time.

## Entry points

| Route                                         | Source                                                                                      | Contract                                                                                                                                         |
| --------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET/POST /api/attendance`                    | [attendance/route.js](../../../../../src/app/api/attendance/route.js)                       | Read a month or range with `summary`, raw `records`, and punch-derived `punchDays`. POST validates and bulk-upserts a strict Employee/date grid. |
| `GET/POST/PUT/DELETE /api/attendance/monthly` | [attendance/monthly/route.js](../../../../../src/app/api/attendance/monthly/route.js)       | Manual `attendance_monthly` aggregates. POST rejects duplicates; PUT updates supplied fields; DELETE needs `id` or Employee/month/year.          |
| `GET /api/attendance/summary`                 | [attendance/summary/route.js](../../../../../src/app/api/attendance/summary/route.js)       | Reads `employee_attendance_summary`; missing table returns an empty success. Adds day details for one Employee and month.                        |
| `POST /api/attendance/webhook`                | [attendance/webhook/route.ts](../../../../../src/app/api/attendance/webhook/route.ts)       | Smart Office punch ingestion. Bearer secret, 1 MB cap, code-to-Employee mapping, idempotent insert into `attendance_logs`.                       |
| `GET /api/users/[id]/attendance`              | [users/[id]/attendance/route.js](../../../../../src/app/api/users/[id]/attendance/route.js) | Dashboard card: current month present days, payable OT, leave totals, CRM login/logout, and idle minutes.                                        |
| `POST /api/work-sessions/close`               | [work-sessions/close/route.ts](../../../../../src/app/api/work-sessions/close/route.ts)     | Page-close beacon. Ends the session user's active Work Session as `beacon`; duplicate beacons are no-ops.                                        |

## Attendance grid write

POST accepts `attendance_records` only. Each row needs a positive integer `employee_id`, a real `YYYY-MM-DD` date, and a known status: `P`, `A`, `HD`, `WO`, `H`, `OT`, or one of the Sandwich leave codes. Duplicate Employee/date pairs are rejected before a transaction opens.

Writes run under `READ COMMITTED` and the shared Employee mutex. The route locks Employees in ascending id order, reads existing rows, then classifies each posted row:

- A row with `leave_application_id` is application-owned. Changing status or remarks returns 409; unchanged rows are skipped.
- A legacy `Leave #N` row matched by an approved application is also protected.
- A derived Sandwich row keeps its conversion and debit when only times or remarks change. A status change reverses the exact stored debit first.
- A normal unchanged row is skipped. Changed rows are upserted and the Sandwich reconciliation and attendance summaries are refreshed.

Marking a day `PL` or `EL` also charges one day through the shared leave ledger, inside the same transaction and Employee locks. A status change on a row that already carries a manual leave debit first reverses that exact recorded debit for its Leave Year; the new leave is then charged, one allocation per Employee and leave type in date order. When the balance is used up the day is saved as `UL` or `LWP` and listed in `leaveOverBalance` as `{employee_id, attendance_date, requested, saved}`. Rows with `NULL` manual columns were never charged, so changing them back to Present refunds nothing.

Casual Leave (`CL`) and Sick Leave (`SL`) are retired for new entries. POST returns 400 when a day newly becomes either; days already recorded keep their code and can still have times or remarks edited.

The response distinguishes `ATTENDANCE_PROTECTED_ROWS` conflicts from other 409s.

## Read-time punch and leave evidence

GET groups rows per Employee and date. `overlayAttendanceRecordPunch` and `buildAttendancePunchDays` in [src/lib/attendance-record-punches.ts](../../../../../src/lib/attendance-record-punches.ts) merge device punches into times and payable OT. [ADR-0007](../../../../../docs/adr/0007-device-punches-override-stored-times.md) owns that merge.

Leave days pass through as fractional evidence. A paid half-day counts 0.5; an unpaid `HD` plus 0.5 reads as half-day loss of pay. The summary totals stay display aggregates; payroll and the attendance report use the shared helpers.

`users/[id]/attendance` reads only the current month. Its fields are deliberately different from the attendance grid: no in/out, session, or punch fields. Missing Employee links, unreadable attendance, and unreadable leave ledger return `null`, never fabricated zeros. A linked empty month returns explicit zero. [ADR-0027](../../../../../docs/adr/0027-dashboard-attendance-state-cues.md) owns the dashboard cues.

CRM login and logout are independent of employment attendance. Login is the earliest successful activity that is not a logout, heartbeat, or idle transition; logout is the latest activity of any kind, including heartbeats. Both are formatted by SQL in the database timezone.

## Webhook boundary

The Smart Office webhook cannot carry a session cookie, so it is a public proxy path authenticated only by `Authorization: Bearer <SMARTOFFICE_WEBHOOK_SECRET>`. Missing configuration returns 500; wrong or missing bearer returns 401 before parsing.

Valid punches map `employeeCode` to `employees.smartoffice_code`. Unmatched codes are stored with `employee_id = NULL`, never dropped. Re-pushed punches hit the `(employee_code, log_date, serial_number)` unique key and become no-ops, except backfilling a newly mapped `employee_id`. Literal unresolved template tokens such as `$$SerialNumber$$` are skipped.

Body read, parse, and size failures return HTTP 200 with a failure body so the sender does not retry a permanently malformed payload. Database failures return 500.

`work-sessions/close` is auth-only and idempotent. The user comes from the session, never the body. An unreadable beacon still closes the session, stamped by the database.

## Workarounds and traps

`attendance` GET derives punches only when `month` or `employee_id` is present. A date-range read without either has no punch overlay. The punch query is wrapped: a missing or empty `attendance_logs` leaves the grid manual.

`attendance_monthly` is a separate manual aggregate. It is not recomputed from daily rows by these handlers. Its POST computes `payable_days` from present + half + paid leave types when omitted; PUT updates only supplied fields.

`attendance/summary` checks for `employee_attendance_summary` with `SELECT 1`. A missing table is a success with `data: []`, not an error. The summary is refreshed by leave and attendance writes in [src/server/leaves/attendance-summary.ts](../../../../../src/server/leaves/attendance-summary.ts), not by the manual monthly route.

The webhook logs payload samples and hit metadata. Its comments mark this as temporary debugging; no secret is logged, but review logs before production changes.

The punch route has two span implementations in the repository. [ADR-0015](../../../../../docs/adr/0015-two-punch-span-implementations.md) owns the distinction; do not assume the dashboard and report calculate spans identically.

## Proof

[attendance route tests](../../../../../src/app/api/attendance/route.test.ts) cover punch merge, fractional leave, duplicate rejection, lock order, protected rows, reversal, and summary refresh. [webhook tests](../../../../../src/app/api/attendance/webhook/route.test.ts) cover bearer auth, batching, idempotency, unmapped codes, and malformed bodies. [dashboard attendance tests](../../../../../src/app/api/users/[id]/attendance/route.test.ts) cover null-versus-zero and CRM access independence. Tests mock the database; they do not prove live SQL.

## Related context

- [Leave](leaves.md) owns applications, balances, Sandwich approval, and reversals.
- [Work time](work-time.md) owns Work Periods and Work Sessions.
- [People](people.md) owns Employee links and `smartoffice_code`.
- [Existing verification coverage](../../../../agents/verification-map.md) locates runtime proof.
