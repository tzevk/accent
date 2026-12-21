# src/utils/

**Scope:** shared infrastructure and legacy domain helpers under [`src/utils/`](../../../../src/utils/). The folder is mixed: routes import it as infrastructure, while payroll and leave logic live here as domain code.

Read the module before trusting its folder. Some files are compatibility code with no importer.

## Entry points

| Concern                            | Start with                                                                                                                                                                                                       | Main callers                                                                                          |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Application database               | [`database.js`](../../../../src/utils/database.js)                                                                                                                                                               | Most API routes and scripts                                                                           |
| Proxy database and admission       | [`proxy-db.ts`](../../../../src/utils/proxy-db.ts), [`session-probe.ts`](../../../../src/utils/session-probe.ts), [`rate-limit-store.ts`](../../../../src/utils/rate-limit-store.ts)                             | [`src/proxy.ts`](../../../../src/proxy.ts)                                                            |
| Sessions and handler authorization | [`session.ts`](../../../../src/utils/session.ts), [`api-permissions.js`](../../../../src/utils/api-permissions.js), [`server-auth.js`](../../../../src/utils/server-auth.js)                                     | API routes, layouts, [`SessionContext.jsx`](../../../../src/context/SessionContext.jsx)               |
| Permission checks                  | [`permissions.js`](../../../../src/utils/permissions.js), [`rbac.js`](../../../../src/utils/rbac.js), [`report-permissions.ts`](../../../../src/utils/report-permissions.ts)                                     | Admin, report, and user routes                                                                        |
| Payroll                            | [`payroll-config.js`](../../../../src/utils/payroll-config.js), [`payroll-calculation.js`](../../../../src/utils/payroll-calculation.js), [`payroll-calculator.js`](../../../../src/utils/payroll-calculator.js) | [`src/app/api/payroll`](../../../../src/app/api/payroll/), payroll hooks and roster code              |
| Leave and attendance               | [`leave-helpers.ts`](../../../../src/utils/leave-helpers.ts), [`sandwich.ts`](../../../../src/utils/sandwich.ts), [`weekly-off.ts`](../../../../src/utils/weekly-off.ts)                                         | Leave and attendance routes, [`manual-sandwich.ts`](../../../../src/server/leaves/manual-sandwich.ts) |
| Work sessions                      | [`activity-logger.ts`](../../../../src/utils/activity-logger.ts), [`work-session-close.js`](../../../../src/utils/work-session-close.js)                                                                         | Activity routes, logout, stale-session sweep                                                          |
| Documents and project access       | [`document-helpers.js`](../../../../src/utils/document-helpers.js), [`project-access.ts`](../../../../src/utils/project-access.ts)                                                                               | Upload/download and project routes                                                                    |

## Data and proxy pools

[`database.js`](../../../../src/utils/database.js) owns the shared `mysql2` pool. Use `withDb()` for one callback and `withTransaction()` for a transaction. `dbConnect()` wraps `release()` against double release. The pool selects `DEV_DB_*`, `STAGING_DB_*`, or `PROD_DB_*` by `NODE_ENV`, supports SSL mode, and can create a missing database.

[`proxy-db.ts`](../../../../src/utils/proxy-db.ts) uses a separate lazy pool. The proxy does not share modules or globals with handlers; [ADR-0011](../../../../docs/adr/0011-session-validation-in-proxy-and-handlers.md) records this boundary. A session predicate change must update both pools.

[`session-probe.ts`](../../../../src/utils/session-probe.ts) caches verdicts for 60 seconds. [`rate-limit-store.ts`](../../../../src/utils/rate-limit-store.ts) stores fixed-window `auth` and `heavy` counters and fails open on a database error. [`schema-cache.js`](../../../../src/utils/schema-cache.js) caches column metadata for ten minutes; it is a compatibility check, not a migration tool.

[`schema-init.js`](../../../../src/utils/schema-init.js) is a 2,829-line historical `CREATE`/`ALTER` bootstrap. No current source imports it. [`drizzle/history`](../../../../drizzle/history/) and the migration runner are the schema authority. Do not extend it or call it from a route.

## Sessions and permissions

[`session.ts`](../../../../src/utils/session.ts) stores only a SHA-256 token hash. [`api-permissions.js`](../../../../src/utils/api-permissions.js) joins sessions to active users, merges permissions, and caches users for 60 seconds. It returns a stale cached user on a database error; the proxy denies without a fresh cache. Expect a short revocation difference between handler and proxy.

`ensurePermission()` returns a denial `Response`; the caller must return it. `canModifyTargetUser()` and `validateUserGrants()` enforce hierarchy and grant subsets. Call `invalidateUserCache()` after changes that affect cached authorization.

[`permissions.js`](../../../../src/utils/permissions.js) and [`rbac.js`](../../../../src/utils/rbac.js) overlap. `rbac.js` owns constants and permission arrays. `permissions.js` also reads nested field-module CRUD, which can grant access without a merged permission key.

[`report-permissions.ts`](../../../../src/utils/report-permissions.ts) checks the `project_activities` field grant with a `project_reports` fallback. Callers handle super admins and `reports:read`.

## Payroll

[`payroll-calculation.js`](../../../../src/utils/payroll-calculation.js) is the pure calculation boundary. [`payroll-calculator.js`](../../../../src/utils/payroll-calculator.js) handles database reads, roster eligibility, locks, slip writes, and agreement provenance. [`payroll-config.js`](../../../../src/utils/payroll-config.js) owns configurable constants and statutory helpers.

Pricing follows [ADR-0010](../../../../docs/adr/0010-hours-logged-pay-basis.md). A canonical profile wins; `salary_structures` is a legacy fallback ([ADR-0001](../../../../docs/adr/0001-payroll-salary-profile-canonical.md)). Effective component rates come from `payroll_schedules`, not the old `da_schedule` table.

Actual mismatch: payroll working days exclude Sundays and `holiday_master` holidays only. Leave and attendance use `isWeeklyOff()`, which also excludes the 2nd and 4th Saturdays.

`payroll-calculator.js` imports run-lock helpers from [`src/app/api/payroll/_lib/payroll-run.js`](../../../../src/app/api/payroll/_lib/payroll-run.js). The utility layer depends on an App Router private module; moving it breaks payroll.

## Leave and working time

[`leave-helpers.ts`](../../../../src/utils/leave-helpers.ts) writes leave across applications, attendance, and balances. The caller must own the transaction and lock the Employee row. The helper does not open a transaction or take that lock. It writes a version-3 attendance audit and refuses unsafe reversal.

[`weekly-off.ts`](../../../../src/utils/weekly-off.ts) owns the Sunday plus 2nd/4th-Saturday rule ([ADR-0004](../../../../docs/adr/0004-unified-weekly-off-rule.md)). [`sandwich.ts`](../../../../src/utils/sandwich.ts) converts a bracketed `WO`/`H` run to the earlier leave code ([ADR-0005](../../../../docs/adr/0005-sandwich-leave-warn-then-deduct.md)).

[`activity-logger.ts`](../../../../src/utils/activity-logger.ts) still runs `CREATE TABLE IF NOT EXISTS` and `ALTER TABLE` for old screen-time tables. Treat this as a runtime-DDL exception, not a pattern. Presence age must stay a SQL `TIMESTAMPDIFF`; JavaScript parsing of `dateStrings` skews the windows across timezones.

[`work-session-close.js`](../../../../src/utils/work-session-close.js) is the single close path for logout, beacon, and sweep. It ends only active sessions and clamps negative durations to zero.

## Other boundaries

[`document-helpers.js`](../../../../src/utils/document-helpers.js) checks project section rights for project files and resource permissions for other entities. It uses `path.basename()` and checks private storage before the legacy public folder.

[`account-links.ts`](../../../../src/utils/account-links.ts), [`account-link-audit.ts`](../../../../src/utils/account-link-audit.ts), and [`account-link-repair.ts`](../../../../src/utils/account-link-repair.ts) hold account-to-Employee compatibility rules. The audit is read-only. Repair is restricted to disabled employee accounts and refuses accounts with recorded history.

[`project-access.ts`](../../../../src/utils/project-access.ts) owns the shared stored team-member vocabulary and the client-safe External predicate used by project/team/activity components. A member is explicit `member_kind: 'employee' | 'external'`; an explicit kind wins, a record without one is external when it carries a vendor account type, vendor reference/name snapshot, or `is_external_team_member: true`, otherwise internal. `getProjectTeamMembership` matches user ID, legacy ID, or email and returns `isMember` (either kind), `isInternal`, `isExternal`, `isLead`, `memberKind`, and the record; only an internal member with the exact role `Project Lead` reads as lead. Legacy external records may carry the User Account id in `employee_id` for matching, but new explicit external records keep `employee_id: null`; internal Employee primary keys never match a User Account id. Assignment access checks `id`, `project_id`, and `project_code`.

## Traps

- Stale handler cache and fresh proxy cache can disagree briefly. Check both on revocation changes.
- Runtime DDL in `activity-logger.ts` is compatibility code. Schema changes belong in migrations.
- `api-cache.js`, `db-safe.js`, and `db-monitor.js` have no importers. `db-safe.js` duplicates `withDb`/`withTransaction`.
- `schema-init.js` is unreferenced historical DDL, not the current schema source.
- Payroll and leave use different working-day definitions. Do not swap their helpers.
- `applyApprovedLeave()` assumes the caller locked the Employee and checked overlaps.
- `payroll-calculator.js` depends on `src/app/api/payroll/_lib/payroll-run.js`.
- `normalizeDate()` converts through `toISOString()` and can shift a local midnight to the previous UTC day. `parseIsoDay()` keeps calendar keys stable.
- `getHolidaysForMonth()` catches database errors and returns an empty holiday list. A payroll holiday read can silently lose holidays.
- `numberToWords.ts` is used only by `buildReceiptHTML.ts`; several pages carry local copies.
- `project-access.ts` treats a member without `member_kind` but with `vendor_id` as external. Do not use it to infer workspace membership: external records match team activity participation only, and a legacy vendor-linked `Project Lead` is never a lead.
- `logActivity()` trusts `x-forwarded-for` for audit IP. Rate limiting uses the proxy identity instead.

## Targeted notes

| File                                                                   | Non-obvious constraint                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`api-permissions.js`](../../../../src/utils/api-permissions.js)       | User cache is keyed by token hash and deduplicates cold reads.                                                                                                                                                                                                                                                                                                                                                                   |
| [`project-access.ts`](../../../../src/utils/project-access.ts)         | `externalTeamMemberLabel` is the client-safe `External - vendor` display label for External Team Members; visible labels use the vendor name, never the linked User Account's personal name.                                                                                                                                                                                                                                     |
| [`db-number-retry.ts`](../../../../src/utils/db-number-retry.ts)       | Retries only duplicate-key, deadlock, and lock-wait errors for generated numbers.                                                                                                                                                                                                                                                                                                                                                |
| [`payroll-calculator.js`](../../../../src/utils/payroll-calculator.js) | Existing slips are skipped, not repriced, except explicit single regeneration (#510) which replaces a draft only after the new draft prices ready. Use evidence writes share the slip transaction. Traced adjustments (#515) priced into a slip are marked applied to it in that same transaction (regeneration detaches the replaced slip's rows first), and persist as the `adjustment_amount` column taken from the snapshot. |
| [`leave-helpers.ts`](../../../../src/utils/leave-helpers.ts)           | Legacy audits cannot restore overwritten attendance fields.                                                                                                                                                                                                                                                                                                                                                                      |
| [`notifications.js`](../../../../src/utils/notifications.js)           | Recipients need both leave read and approve grants, or super admin.                                                                                                                                                                                                                                                                                                                                                              |
| [`invoice-validation.ts`](../../../../src/utils/invoice-validation.ts) | Duplicate-key classification reads the SQL message for invoice and PO keys.                                                                                                                                                                                                                                                                                                                                                      |
| [`server-auth.js`](../../../../src/utils/server-auth.js)               | `requireServerAuth()` returns `redirectTo`; the caller redirects.                                                                                                                                                                                                                                                                                                                                                                |
| [`schema-init.js`](../../../../src/utils/schema-init.js)               | Historical only; no importer exists in the current tree.                                                                                                                                                                                                                                                                                                                                                                         |

## Authority and proof

- [Database invariants](../../../../CODING_STANDARDS.md#database-and-data-invariants) and [security rules](../../../../CODING_STANDARDS.md#authentication-and-security).
- [ADR-0010](../../../../docs/adr/0010-hours-logged-pay-basis.md), [ADR-0001](../../../../docs/adr/0001-payroll-salary-profile-canonical.md), [ADR-0004](../../../../docs/adr/0004-unified-weekly-off-rule.md), [ADR-0005](../../../../docs/adr/0005-sandwich-leave-warn-then-deduct.md).
- [Payroll operator guide](../../../../docs/app/payroll/operator-guide.md) and [DDL audit](../../../../docs/explanations/DDL_AND_SOFT_DELETE_AUDIT.md).
- Colocated tests are nearest proof for pure helpers and mocked database contracts. They do not prove routes, a live database, or a browser journey. Use the [verification map](../../../../docs/agents/verification-map.md) for those.
