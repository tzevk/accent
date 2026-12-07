# src/app/api/ — people and organizations

**Scope:** Employee records, Employee master data, Companies, and Vendors under `src/app/api`. The order-to-cash and payroll routes consume these records; this guide covers only the people and organization directories.

These handlers own the business identity that other modules reference. A login links to an Employee, attendance and leave reference that Employee, and payroll exports read salary structures. Deletion and deactivation here therefore cross into account and session behavior.

## Entry points

| Route                                             | Source                                                                                                                                             | Contract                                                                                                                                                                                     |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET/POST/PUT/DELETE /api/employees`              | [employees/route.js](../../../../../src/app/api/employees/route.js)                                                                                | Paginated Employee directory, creation with generated `ATS###` codes, allowlisted updates, soft delete. Creation and update reject `username`/`user_id`; account ownership belongs to users. |
| `GET/PUT/DELETE /api/employees/[id]`              | [employees/[id]/route.js](../../../../../src/app/api/employees/[id]/route.js)                                                                      | Single record with linked-account columns. GET strips bank, PAN, Aadhaar, PF, ESI, and gratuity fields unless the caller is the person, a super admin, or holds `payroll:read`.              |
| `GET /api/employees/list`                         | [employees/list/route.js](../../../../../src/app/api/employees/list/route.js)                                                                      | List-page read with parallel filters, stats, and `no-store`. Allows `users:create` and `users:update` callers so account linking can find an Employee.                                       |
| `POST/GET /api/employees/import`                  | [employees/import/route.js](../../../../../src/app/api/employees/import/route.js)                                                                  | CSV-only import and CSV/Excel template. Header matching accepts several aliases; email is generated as `first.last@accentcrm.com`.                                                           |
| `GET /api/employees/salary-structure/export`      | [salary export](../../../../../src/app/api/employees/salary-structure/export/route.js)                                                             | Excel workbook of all salary profiles, structures, and components. Requires `payroll:read`, never `employees:read`.                                                                          |
| `GET /api/employees/[id]/salary-structure/export` | [employee salary export](../../../../../src/app/api/employees/[id]/salary-structure/export/route.js)                                               | Same data for one Employee, including a legacy structures sheet.                                                                                                                             |
| `GET /api/employee-master`                        | [employee-master/route.js](../../../../../src/app/api/employee-master/route.js)                                                                    | Active Employee dropdown data behind `employees:read`.                                                                                                                                       |
| `GET /api/employee-master/list`                   | [employee-master/list/route.js](../../../../../src/app/api/employee-master/list/route.js)                                                          | Auth-only dropdown data with a 60-second private cache. It intentionally skips the resource grant.                                                                                           |
| `GET/POST/PUT/DELETE /api/companies`, `[id]`      | [companies/route.js](../../../../../src/app/api/companies/route.js), [companies/[id]/route.js](../../../../../src/app/api/companies/[id]/route.js) | Soft-deleted company records. Creation auto-generates `COM-00001`; reads allow `companies:read` or `leads:read` for lead-form dropdowns.                                                     |
| `POST /api/companies/import`                      | [companies/import/route.js](../../../../../src/app/api/companies/import/route.js)                                                                  | Imports JSON rows or the first Excel sheet. Excel uses only columns A and B as company id and name.                                                                                          |
| `GET/POST /api/companies/migrate-ids`             | [companies/migrate-ids/route.js](../../../../../src/app/api/companies/migrate-ids/route.js)                                                        | Super-admin dry run and transactional rewrite of invalid company ids to collision-free `COM-XXXXX`.                                                                                          |
| `GET/POST /api/vendors`, `[id]`                   | [vendors/route.js](../../../../../src/app/api/vendors/route.js), [vendors/[id]/route.js](../../../../../src/app/api/vendors/[id]/route.js)         | Vendor CRUD with `vendors:*` grants and soft delete. Vendor ids use `NNN-MM-YYYY` when omitted.                                                                                              |

## Boundaries and decisions

Employee deletion is soft. Collection DELETE refuses a linked account (409) and an Employee managing others (400). Item DELETE checks only the linked account before soft-deleting.

Employee status changes sync linked users best-effort. Deactivation sets `users.is_active = 0`, `status = 'inactive'`, revokes sessions, and invalidates the user cache. Activation does not restore account access: the account is managed separately. [SEC-05 tests](../../../../../src/app/api/users/sec05-deactivation.test.ts) and [account-link tests](../../../../../src/app/api/employees/account-links.test.ts) assert this asymmetry.

`employee-master/list` is intentionally auth-only: it supplies dropdown reference data, while detail and mutation routes remain permission-gated. The heavier `/api/employee-master` route requires `employees:read`.

Salary is payroll data. [Issue #451 tests](../../../../../src/app/api/employees/salary-structure/export/route.test.ts) prove that `employees:read` alone gets 403 and `payroll:read` alone can export. [ADR-0001](../../../../../docs/adr/0001-payroll-salary-profile-canonical.md) and [ADR-0036](../../../../../docs/adr/0036-effective-dated-salary-revisions.md) own salary-profile authority and dated revisions.

Company reads join `leads` by company name, because the leads table stores a string rather than a company id. Follow-up counts come from `lead_activities` with `status = 'Scheduled'`. The `?lean=true` path skips both aggregates for dropdowns.

## Workarounds and traps

`employees/route.js` uses `SHOW COLUMNS FROM employees` to filter insert and update fields against the live schema. An update silently drops empty strings and `null`, so it cannot clear most fields; use the dedicated [profile route](identity.md) for self-service contact clearing.

The collection PUT and item PUT have different field lists. The item route supports `reporting_to` and `smartoffice_code`, but not bank fields or `device_code`. The collection route supports bank fields and `device_code`. Check the exact handler before adding a field.

`companies/import/route.js` assigns `db` inside two helper functions without declaring it, then references it from the outer `finally`. Treat connection ownership there as fragile and verify the actual path before changing it. The Excel path reads only two columns; extra columns are ignored.

`companies` migration is the only route in this group that changes primary business identifiers across rows. It is super-admin-only, dry-runs on GET, and commits on POST. Do not run it as part of an unrelated data fix.

`vendors` reads with `db.query` while writes use `db.execute`. Vendor GET returns every column, including bank details, to any `vendors:read` holder; no PII filter exists.

Employee list routes omit bank and statutory identity fields, but they do expose device and smart-office codes. `employees/[id]` selects the sensitive fields and sanitizes them by caller. [SEC-07 tests](../../../../../src/app/api/users/sec07-pii-leakage.test.ts) prove the sanitization boundaries.

## Related context

- [Access](access.md) covers account creation, ownership rules, and permission escalation.
- [Identity](identity.md) covers the session copy of `users.employee_id`.
- [Attendance](attendance.md) and [leave](leaves.md) consume Employee ids.
- [Payroll map](payroll/README.md) owns the payroll side of salary structures.
- [Existing verification coverage](../../../../agents/verification-map.md) locates the relevant proof.
