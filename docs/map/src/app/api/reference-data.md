# src/app/api/ — reference data

**Scope:** settings and operational master data under `src/app/api/masters`, `src/app/api/software-master`, `src/app/api/software`, `src/app/api/software-versions`, `src/app/api/holiday-calendar`, and `src/app/api/seed/categories`.

These routes supply dropdowns and lookup records for expenses, accounting, projects, and software delivery. They are mostly thin CRUD over dedicated `*_master` tables. Permissions and deletion semantics differ per family.

## Entry points

| Route                                                             | Source                                                                                                                                                                                       | Contract                                                                                                |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `GET/POST/PUT/DELETE /api/masters/account-heads`                  | [account-heads/route.js](../../../../../src/app/api/masters/account-heads/route.js)                                                                                                          | `account_head_master` CRUD behind `accounts:*`; hard delete.                                            |
| `GET/POST/PUT/DELETE /api/masters/accounts`                       | [accounts/route.js](../../../../../src/app/api/masters/accounts/route.js)                                                                                                                    | `account_master` CRUD behind `accounts:*`; `?active=true` filter; hard delete.                          |
| `GET/POST/PUT/DELETE /api/masters/banks`                          | [banks/route.js](../../../../../src/app/api/masters/banks/route.js)                                                                                                                          | `bank_master` CRUD behind `accounts:*`; PascalCase columns; UUID `BankID`; hard delete.                 |
| `GET/POST/PUT/DELETE /api/masters/categories`                     | [categories/route.js](../../../../../src/app/api/masters/categories/route.js)                                                                                                                | `category_master` CRUD behind `settings:*`; hard delete.                                                |
| `GET/POST/PUT/DELETE /api/masters/descriptions`                   | [descriptions/route.js](../../../../../src/app/api/masters/descriptions/route.js)                                                                                                            | `description_master` CRUD behind `settings:*`; hard delete.                                             |
| `GET/POST/PUT/DELETE /api/masters/holidays`                       | [holidays/route.js](../../../../../src/app/api/masters/holidays/route.js)                                                                                                                    | `holiday_master` CRUD behind `employees:*`; year/type/optional filters; hard delete.                    |
| `GET /api/holiday-calendar`                                       | [holiday-calendar/route.ts](../../../../../src/app/api/holiday-calendar/route.ts)                                                                                                            | Auth-only read of active, non-optional `holiday_master` rows as `{ date, name }`; no writes.            |
| `GET/POST /api/masters/deliverable-categories`, `PUT/DELETE [id]` | [deliverable-categories/route.ts](../../../../../src/app/api/masters/deliverable-categories/route.ts), [[id] route](../../../../../src/app/api/masters/deliverable-categories/[id]/route.ts) | Soft-deleted deliverable categories behind `deliverables:*`, with activity logging.                     |
| `GET/POST /api/masters/deliverables`, `PUT/DELETE [id]`           | [deliverables/route.ts](../../../../../src/app/api/masters/deliverables/route.ts), [[id] route](../../../../../src/app/api/masters/deliverables/[id]/route.ts)                               | Soft-deleted deliverable names behind `deliverables:*`, with activity logging.                          |
| `GET/POST/PUT/DELETE /api/software-master`                        | [software-master/route.js](../../../../../src/app/api/software-master/route.js)                                                                                                              | Software category tree behind `settings:*`; deleting a category soft-deletes its software and versions. |
| `GET/POST/PUT/DELETE /api/software`                               | [software/route.js](../../../../../src/app/api/software/route.js)                                                                                                                            | Flat software CRUD behind `settings:*`; delete soft-deletes its versions first.                         |
| `GET/POST/PUT/DELETE /api/software-versions`                      | [software-versions/route.js](../../../../../src/app/api/software-versions/route.js)                                                                                                          | Flat version CRUD behind `settings:*`; soft delete.                                                     |
| `POST /api/seed/categories`                                       | [seed/categories/route.js](../../../../../src/app/api/seed/categories/route.js)                                                                                                              | Inserts the built-in expense/cash category list into `category_master`.                                 |

## Permission and deletion boundaries

`masters/account-heads`, `accounts`, and `banks` use the `accounts` resource. `categories` and `descriptions` use `settings`. `holidays` uses `employees`. Deliverables use `deliverables`. Software uses `settings`.

Account heads, accounts, banks, categories, descriptions, and holidays hard-delete. Deliverable categories and deliverables set `isDelete = 1`, `deleted_at`, and `deleted_by`. Software and versions set `isDelete = 1` without a deleted-by audit.

The deliverable and deliverable-category handlers log create, update, and delete activity. Software handlers and the older master handlers do not.

## Naming differences

`banks` is the only master family with PascalCase database and JSON fields: `BankID`, `BankCode`, `BankName`, `IFSC_Prefix`, `SWIFT_Code`, `LEI_Code`, `HeadOfficeAddress`, and `IsActive`. The other masters use snake_case. Do not normalize the response shape without checking the bank form.

`accounts` uses `account_code`, `account_name`, `account_type`, `description`, and `is_active`. `account-heads` uses only `account_head_name` and `is_active`; it has no code or type.

`software-master` returns categories with nested software and nested versions. The flat `software` and `software-versions` routes expose the same records without the tree.

## Holiday and leave linkage

`holidays` reads by calendar year, optional type, and `include_optional`. The default includes optional holidays. Leave preview and approval use active holidays through shared helpers, so a holiday edit changes future Sandwich and duration calculations.

The route uses `connection.end()` rather than `release()`. Treat that as an existing connection inconsistency. It also expects `holiday_master.is_active` to be true for reads.

`GET /api/holiday-calendar` is the read-only companion the My Project Activities grid uses to place day-off markers. It requires only a session (`getCurrentUser`), never an `employees:*` permission, and answers 401 without touching the database when the session is missing. It returns every ACTIVE, NON-OPTIONAL `holiday_master` row oldest first as `{ success: true, data: [{ date: 'YYYY-MM-DD', name }] }`. `COALESCE(is_optional, 0) = 0` matches leave, attendance, and payroll, so a NULL optional flag still counts as a company holiday. The payload carries no count, paging, search, or totals, and it is not the weekly-off calendar: Sundays and 2nd/4th Saturdays still come from `@/utils/weekly-off`, so 1st/3rd/5th Saturdays get no marker.

## Software cascade

`software-master` DELETE updates versions for all software in the category, then the software rows, then the category. Missing tables are tolerated for the first two steps. `software` DELETE updates versions for that software, then the software row. `software-versions` DELETE checks existence before the soft delete and logs each step.

The version DELETE calls `db.release()` in the success path and again in `finally`. Releasing a mysql2 pooled connection twice is tolerated in practice but is not a pattern to copy.

## Seed categories trap

`seed/categories` calls `getCurrentUser()` with no request. `getCurrentUser` reads the session cookie from its `request` argument, so with no argument it returns `null` and the handler answers 403. The category list and insert loop exist, but this route cannot currently pass its own super-admin check through this call shape.

The insert loop skips duplicate-key errors (`errno === 1062`) and counts them. It is a POST-only seeding action with no body and no idempotency key beyond the category name constraint.

## Workarounds and traps

`masters/account-heads` and `masters/accounts` both exist and are easy to confuse. Account heads are labels; accounts carry codes, types, and descriptions.

`software-master` GET wraps only the software and version queries in `try/catch`; the category query must succeed. A database missing `software_categories` fails the whole tree.

`software` POST does not verify that `category_id` exists. The database must enforce it, or an orphan row can result. `software-versions` POST likewise does not verify `software_id`.

Most master writes validate only the primary name. `is_active` defaults to true when omitted, but `is_active: false` is preserved. String names are trimmed; only account names and codes are checked for duplicates in the route.

## Proof

No route tests are colocated with the master handlers in this slice. `holiday-calendar` is the exception: its route test pins the 401-without-DB gate, the success payload, and the 500-on-read-failure status. The schedule and category seeds are exercised indirectly by broader tests. Use the [existing verification coverage](../../../../agents/verification-map.md) before changing a master that payroll, leave, expenses, or project forms depend on.

## Related context

- [Documents](documents.md) references `documents_master`, not a master in this guide.
- [Leave](leaves.md) consumes active holidays.
- [Access](access.md) owns the `settings` and `accounts` permission catalog.
- [Coding standards](../../../../../CODING_STANDARDS.md#database-and-data-invariants) own soft-delete and connection rules.
