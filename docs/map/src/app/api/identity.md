# src/app/api/ — identity and sessions

**Scope:** login, logout, session lookup, self-service profile and password, `me/*` endpoints, and the linked-Employee helper. This topic guide covers `login/`, `logout/`, `session/`, `settings/`, and `me/` under `src/app/api`.

The browser authenticates with one opaque cookie. These handlers turn that cookie into a user, expose only the signed-in person's data, and revoke access when credentials or accounts change.

## Entry points

| Route                           | Source                                                                              | Contract                                                                                                                                                                             |
| ------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /api/login`               | [login/route.js](../../../../../src/app/api/login/route.js)                         | Accepts username or email plus password. Checks active account state, verifies bcrypt or legacy plaintext, upgrades old hashes, creates a 30-day server session, and sets `session`. |
| `POST /api/logout`              | [logout/route.js](../../../../../src/app/api/logout/route.js)                       | Revokes the cookie's session row, clears the user cache entry, ends the caller's Work Session as `logout`, and clears the cookie. DB failure still returns success.                  |
| `GET /api/session`              | [session/route.js](../../../../../src/app/api/session/route.js)                     | Returns `authenticated`, the user, and a navigation-only `hasProjectAccess` flag. Project routes still authorize each request.                                                       |
| `GET/PUT /api/settings/profile` | [settings/profile/route.js](../../../../../src/app/api/settings/profile/route.js)   | Returns the user with role, direct, and merged permissions. PUT allows a narrow profile and Employee contact-field set.                                                              |
| `POST /api/settings/password`   | [settings/password/route.js](../../../../../src/app/api/settings/password/route.js) | Verifies the current password, enforces six characters, stores a bcrypt hash, and revokes every session.                                                                             |
| `GET /api/me/payslips`          | [me/payslips/route.js](../../../../../src/app/api/me/payslips/route.js)             | The signed-in Employee's Payroll Slips, filtered by the shared publish rule. No payroll permission is required.                                                                      |
| `GET /api/me/payslips/pdf`      | [me/payslips/pdf/route.js](../../../../../src/app/api/me/payslips/pdf/route.js)     | One month's own Payroll Slip as PDF, using the slip's recorded salary context.                                                                                                       |
| `GET /api/me/timesheet`         | [me/timesheet/route.ts](../../../../../src/app/api/me/timesheet/route.ts)           | The signed-in Employee's Timesheet through the admin report data source, with the current submitted version.                                                                         |
| `POST /api/me/timesheet`        | [me/timesheet/route.ts](../../../../../src/app/api/me/timesheet/route.ts)           | Submits the session Employee's month for payroll. The server reads the recorded work and freezes Payable Hours and evidence; another Employee's id is refused.                       |

`me/_lib/session-employee.js` re-reads `users.employee_id` from the database for self-service routes, so authorization does not depend on the cached session copy. It never accepts an Employee id from the request.

## Boundaries and decisions

Session identity lives in [src/utils/session.ts](../../../../../src/utils/session.ts) and [src/utils/api-permissions.js](../../../../../src/utils/api-permissions.js). A raw 32-byte token is stored only as a SHA-256 hash. The user cache holds the token hash for 60 seconds, so logout and permission changes invalidate it explicitly.

The `me/*` routes deliberately skip `ensurePermission`: ordinary employees hold no payroll or report grants. Identity comes from the session, and a caller-supplied `employee_id` is ignored on reads. A submission that names another Employee is refused, not ignored. Missing links produce empty state, not another employee's data.

Payroll Slip visibility comes from `SLIP_VISIBILITY` in [payroll/_lib/payroll-run.js](../../../../../src/app/api/payroll/_lib/payroll-run.js): a month is visible when no first run exists, or when that run is finalized or paid. [ADR-0008](../../../../../docs/adr/0008-payroll-run-lock-and-route-tree.md) owns the run lock, [ADR-0009](../../../../../docs/adr/0009-payroll-slip-figures-are-the-snapshot.md) owns snapshot figures, and [ADR-0036](../../../../../docs/adr/0036-effective-dated-salary-revisions.md) owns dated revisions.

`login` must be reachable without a session and validates credentials before issuing a cookie. `logout` and `session` also tolerate a missing or expired cookie; they read it and return a cleared session or `authenticated: false`. The proxy's wider public-path rule and its other endpoints belong to [ADR-0014](../../../../../docs/adr/0014-unauthenticated-endpoint-allowlist.md). Proxy admission never replaces handler authorization; see [authentication and security](../../../../../CODING_STANDARDS.md#authentication-and-security).

## Workarounds and traps

`login` clears four legacy cookie names (`auth`, `user_id`, `is_super_admin`, `session_permissions`). It must not reissue them: they are forgeable. The login test asserts the raw token never reaches the database and no cookie is set on failure.

`settings/profile` auto-creates and links a minimal Employee for a non-super-admin who edits Employee fields without a link. A duplicate email falls back to linking the existing Employee. It uses `db.end()`, unlike most routes that release a pooled connection.

`session` scans every project and the lead policy only to decide whether the Projects navigation item appears. A failed scan keeps the session authenticated and returns `hasProjectAccess: false`; it does not fail the session request.

`logout` resolves the user id from `revokeSession`, so an unknown or already-deleted token invalidates nothing. `me/payslips/pdf` returns the same 404 for an unlinked Employee, a missing slip, and a draft run, so the reason is not disclosed.

The [identity tests](../../../../../src/app/api/login/route.test.ts) prove cookie issuance and deactivation. The [payslip tests](../../../../../src/app/api/me/payslips/route.test.ts), [PDF tests](../../../../../src/app/api/me/payslips/pdf/route.test.ts), [salary-context tests](../../../../../src/app/api/me/payslips/pdf/salary-context.test.ts), and [timesheet tests](../../../../../src/app/api/me/timesheet/route.test.ts) prove session-scoped identity and that a submission cannot name another Employee. Tests mock the database; treat them as contract evidence, not SQL proof. The submission store's MariaDB test is opt-in against the owned disposable database.

## Related context

- [People](people.md) covers Employee records and their account links.
- [Access](access.md) covers user accounts, roles, and permission revocation.
- [Work time](work-time.md) covers Work Sessions and the Timesheet report source.
- [Attendance](attendance.md) covers the Employee attendance data behind the dashboard.
- [Existing verification coverage](../../../../agents/verification-map.md) locates the matching runtime proof.
