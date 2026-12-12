# src/app/api/payroll/

**Scope:** payroll generation, month runs, slips, component rates, salary agreements, exports, and the admin PDF. The payroll pages live under `src/app/admin/payroll/`; the shared calculation and snapshot readers live under `src/lib/` and `src/utils/`.

Payroll is a financial snapshot system, not a live recalculation system.
Read [ADR-0008](../../../../../../docs/adr/0008-payroll-run-lock-and-route-tree.md), [ADR-0009](../../../../../../docs/adr/0009-payroll-slip-figures-are-the-snapshot.md), and [ADR-0010](../../../../../../docs/adr/0010-hours-logged-pay-basis.md) before changing behavior here.

## Entry points

| Area                                                 | Guide or file                                                                                                                                                                |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run lifecycle: read, submit, mark paid, reopen       | [runs/](runs/README.md)                                                                                                                                                      |
| Shared run lock, audit, company-sheet projection     | [_lib/](_lib/README.md)                                                                                                                                                      |
| Slip listing, payment edits, deletion, company sheet | [slips/](slips/README.md)                                                                                                                                                    |
| Draft review: read, edit one line, recalculate       | [slips/draft/route.ts](../../../../../../src/app/api/payroll/slips/draft/route.ts)                                                                                         |
| Payroll Corrections and finance queue                | [corrections/route.ts](../../../../../../src/app/api/payroll/corrections/route.ts), [server module](../../../server/payroll-corrections/README.md)                          |
| Component-rate CRUD and current values               | [schedules/](schedules/README.md)                                                                                                                                            |
| DA schedule facade and current DA                    | [da-schedule/](da-schedule/README.md)                                                                                                                                        |
| Salary agreement commands and directory reads        | [salary-profile/](salary-profile/README.md)                                                                                                                                  |
| Calculation settings list/record                     | [calculation-settings/](calculation-settings/README.md)                                                                                                                      |
| Reviewed statutory selection                         | [statutory-selection/route.ts](../../../../../../src/app/api/payroll/statutory-selection/route.ts)                                                                           |
| Statutory reconciliation and downloads               | [statutory-export/route.ts](../../../../../../src/app/api/payroll/statutory-export/route.ts)                                                                                 |
| Generate/preview a month                             | [generate/route.js](../../../../../../src/app/api/payroll/generate/route.js), [generate/frappe-preview.ts](../../../../../../src/app/api/payroll/generate/frappe-preview.ts) |
| Agreed-pay cutover and its review history            | [cutover/route.ts](../../../../../../src/app/api/payroll/cutover/route.ts)                                                                                                  |
| Bulk slip PDF                                        | [bulk-pdf/route.js](../../../../../../src/app/api/payroll/bulk-pdf/route.js)                                                                                                 |
| Excel pay sheet                                      | [export-sheet/route.js](../../../../../../src/app/api/payroll/export-sheet/route.js)                                                                                         |
| Salary Profile directory projection                  | [employees-with-profiles/route.js](../../../../../../src/app/api/payroll/employees-with-profiles/route.js)                                                                   |
| Test permission/audit helpers                        | [test-perms.ts](../../../../../../src/app/api/payroll/test-perms.ts), [audit-rows.ts](../../../../../../src/app/api/payroll/audit-rows.ts)                                   |
| Cross-route figure proof                             | [slip-figures.test.ts](../../../../../../src/app/api/payroll/slip-figures.test.ts)                                                                                           |

## Authorization

Every exported handler in this subtree calls `ensurePermission(payroll, …)`.
There is no `employees:*` fallback; the tests repeatedly deny an employees-only caller.

- Reads: `payroll:read`.
- Generate, submit, mark paid, slip payment edits, schedules, salary writes, cutover changes: `payroll:create` / `update` (the cutover read is `GET /api/payroll/cutover`; a change is `PUT`, `payroll:update`).
- Calculation-settings record: `payroll:update` (list is `payroll:read`).
- Deletes: `payroll:delete`.
- Reopen: `payroll:update` **and** a session `is_super_admin` check.
- Salary cancellation specifically needs `payroll:delete`; the other salary operations need `payroll:update`.

Do not copy the session check as a resource grant. The manual super-admin check is additional to `ensurePermission`.

## Month lifecycle

1. **Generate** creates the month's `payroll_runs` row as `draft` on first use, then re-reads it with `FOR UPDATE`. Generate, submit, and reopen serialize on that row.
2. **Submit** attempts each draft Payroll Slip in its own savepoint against the shared monthly roster, naming every gap instead of omitting it: a submitted slip freezes its allocation, records payroll use, marks its Timesheet version payrolled, and audits in that savepoint; a Frappe-priced slip must additionally carry verifiable provenance. When every expected member is submitted the run flips `draft → finalized` with a guarded update; a partial attempt stays `processing`.
3. **Mark paid** is allowed only on a finalized run. It updates every unpaid/differently-paid slip and audits each changed slip. The run's paid state is derived from its slips, never stored.
4. **Reopen** is super-admin-only and refused while any slip is paid. It clears the signed-off totals and returns the run to `draft`; saved rosters remain as history.

Locked statuses are `finalized` and `paid`. A locked month refuses slip generation and slip deletion until reopened.

## Snapshot boundaries

- A Payroll Slip's own columns are its money snapshot. Readers use `slipFigures` / `normalizedSlipFigures` from `src/lib/payroll.js`; they do not re-price a past month from today's Salary Profile ([ADR-0009](../../../../../../docs/adr/0009-payroll-slip-figures-are-the-snapshot.md)).
- `employee_salary_profile` is canonical; `salary_structures` is a read-only period fallback ([ADR-0001](../../../../../../docs/adr/0001-payroll-salary-profile-canonical.md)).
- Salary writes use dated revisions and a payroll-use ledger; a used agreement cannot be edited in place ([ADR-0036](../../../../../../docs/adr/0036-effective-dated-salary-revisions.md)).
- Finalize stores the validated roster and freezes allocations. A later master-data change cannot add salary cost to the locked month.
- The month's DA Component Rate may re-split Basic/DA, but Basic+DA stays the snapshot's amount.

There is no payroll import route in this subtree. The PDF and Excel downloads are the output edges; salary and employee imports live outside these handlers.

## Generate

[generate/route.js](../../../../../../src/app/api/payroll/generate/route.js) handles single, batch, all, and preview requests.

- Before `PAYROLL_FRAPPE_START_MONTH`, the existing calculator and roster are used. An explicit `preview: true` with `calculator: 'frappe'`, `employee_id`, and a `YYYY-MM` `month` can compare the new calculation without activating it.
- Activated preview and generation use the same stored Payroll Agreements, settings, statutory selection, and evidence. Requests cannot override statutory pricing inputs. Preview never locks or writes. Generation returns named blockers for Employees it could not price.
- Before the agreed-pay cutover month, the legacy formula stands; from the cutover month, monthly and hourly slips price from the reviewed agreement (Pay Basis) recorded on the Salary Profile. All modes use `loadPayrollRunRoster` for membership. Draft creation is refused before the requested month ends in IST (`422 payroll_month_not_ended`); preview is allowed for any month.
- Write modes run in one transaction: lock/create the run, then call `generateMonthlyPayroll`, `generatePayrollSlipsBatch`, or `generatePayrollSlip` with that connection and run id.
- A locked run returns `409` before pricing. A lock race maps `ER_LOCK_DEADLOCK` / `ER_LOCK_WAIT_TIMEOUT` to `409 payroll_run_busy`.
- `PayrollGenerationError` carries the status, code, and review reason; the route maps it to JSON.
- The write path does not take an unlocked roster snapshot; the generator owns the roster read and Employee locks.

## Bulk PDF

[bulk-pdf/route.js](../../../../../../src/app/api/payroll/bulk-pdf/route.js) requires `payroll:read` and `month`.

- It reads slips with employee identity, resolves one recorded/confirmed salary context per slip, filters by `salary_type`, and normalizes through `normalizeSlips`.
- `renderSlipsPdf` gives one page per slip. A month export uses `Payroll_Slips_YYYY-MM.pdf`; a single-employee export uses the slip filename.
- A month with no matching slips is `404` JSON, not an empty PDF.
- The DA lookup and context resolution happen before rendering; the route does not re-price a slip.

## Export sheet

[export-sheet/route.js](../../../../../../src/app/api/payroll/export-sheet/route.js) requires `payroll:read` and `month`.

- It supports a payroll sheet and a contract sheet. The payroll table has 36 columns; the contract table has 5.
- Basic/DA come from `slipFigures`; other earnings and deductions come from the slip's stored columns. The sheet does not re-prorate pay for absences ([ADR-0010](../../../../../../docs/adr/0010-hours-logged-pay-basis.md)).
- Loan and advance come from the period-effective canonical agreement in the slip's salary context. A later profile does not supply an earlier month's deduction; when the context is not canonical, the slip's stored columns stand.
- Live daily LWP comes from `employee_attendance`. An HD row contributes `leave_days` (for example 0.5). If an employee has no daily rows, the slip's `lop_days` stands.
- The live LWP query is one Drizzle `sql` read over the pooled connection; the rest of the route is raw SQL.
- February uses `FEBRUARY_PT`; MLWF is deducted only in June and December.
- The response is a native `Response` without `Content-Length`, because compression would make the raw length wrong. Do not add it.
- Tests pin recorded-context loan selection, Contract/Payroll separation, HD fractions, and the summary-cache avoidance.

## Employees with profiles

[employees-with-profiles/route.js](../../../../../../src/app/api/payroll/employees-with-profiles/route.js) requires `payroll:read` only.

- Query: `date` or `month`, `search`, `stream=payroll|contract|missing`, `page`, `limit`, `include_inactive=1`.
- `parseSalaryDirectoryQuery` rejects invalid dates and pagination before the DB.
- The result is the requested-period agreement state, never the newest agreement as a substitute for an uncovered period.
- Each row is `selected`, `unavailable`, or `ambiguous`; counts separate payroll, contract, missing, and ambiguous.
- The route releases its connection defensively and ignores release errors.

## Test helpers

- [test-perms.ts](../../../../../../src/app/api/payroll/test-perms.ts) builds a fake `ensurePermission` that authorizes only listed `resource:permission` keys and returns `403` otherwise. Use it to pin which resource a route consults.
- [audit-rows.ts](../../../../../../src/app/api/payroll/audit-rows.ts) decodes `payroll_audit_logs` INSERT bindings into named fields, so suites assert attribution rather than argument positions.

## Workarounds and traps

- Most routes use pooled `release()`; [schedules](schedules/README.md) and [da-schedule](da-schedule/README.md) use `db.end()` or a mix. Do not move a pooled connection across that boundary.
- Generate, finalize, and salary writes use `withTransaction` with `SALARY_WRITE_ISOLATION` (READ COMMITTED). The reason is documented in [salary write isolation](../../../../../../src/lib/salary-write-isolation.ts) and ADR-0036.
- `payrollPeriod` accepts `YYYY-MM` and `YYYY-MM-01` and normalizes to the first of the month. `payroll_slips.month` is a DATE; comparing a short string would miss.
- Route tests mock `@/utils/database` and import the route dynamically. Mock hoisting order matters; DB mocks return `[rows, fields]`.
- The operator guide's status banner is historical. Current code contains the Salary Profiles routes, commands, and schema migration; do not infer "not implemented" from the banner alone.

## Existing proof

This subtree has the densest route tests in the API:

- [generate/route.test.ts](../../../../../../src/app/api/payroll/generate/route.test.ts)
- [runs/route.test.ts](../../../../../../src/app/api/payroll/runs/route.test.ts)
- [runs/finalize/route.test.ts](../../../../../../src/app/api/payroll/runs/finalize/route.test.ts)
- [runs/mark-paid/route.test.ts](../../../../../../src/app/api/payroll/runs/mark-paid/route.test.ts)
- [runs/reopen/route.test.ts](../../../../../../src/app/api/payroll/runs/reopen/route.test.ts)
- [slips/route.test.ts](../../../../../../src/app/api/payroll/slips/route.test.ts)
- [slips/salary-context.test.ts](../../../../../../src/app/api/payroll/slips/salary-context.test.ts)
- [slip-figures.test.ts](../../../../../../src/app/api/payroll/slip-figures.test.ts)
- Rate, salary-profile, PDF, export, and directory suites linked from their folder guides.

The suites prove response contracts, permission branches, fixture-driven calculations, and some SQL-shape assertions with a mocked database.
They do not prove MariaDB locks, real PDF bytes, or a production payroll run.
Use the [verification map](../../../../../../docs/agents/verification-map.md) for the wider proof picture.

## Related context

- [Payroll operator guide](../../../../../../docs/app/payroll/operator-guide.md) owns the day-to-day procedure and symptom table.
- [Payroll documentation map](../../../../../../docs/map/docs/app/payroll/README.md) distinguishes current behavior from plans.
- [Company expenditure library](../../../../../../src/lib/company-expenditure/index.ts) consumes finalized payroll allocations.
