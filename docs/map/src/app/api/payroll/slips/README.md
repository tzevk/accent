# src/app/api/payroll/slips/

**Scope:** the Payroll Slip listing and single-slip read, the payment-state edit, deletion, and the opt-in company-sheet projection.

A slip is a snapshot. This route reads the slip's own columns and its recorded/confirmed salary context; it never regenerates a month ([ADR-0009](../../../../../../../docs/adr/0009-payroll-slip-figures-are-the-snapshot.md)).

## Entry points

| File                                                                                            | Contract                                                                                                |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| [route.js](../../../../../../../src/app/api/payroll/slips/route.js)                             | `GET` list/single; `PUT` payment fields; `DELETE` one or all.                                           |
| [route.test.ts](../../../../../../../src/app/api/payroll/slips/route.test.ts)                   | Single-slip read, DA normalization, deletion lock, payment audit, omitted-field binding, company sheet. |
| [salary-context.test.ts](../../../../../../../src/app/api/payroll/slips/salary-context.test.ts) | Recorded/confirmed/ambiguous contexts and stream filtering.                                             |

The root [slip-figures.test.ts](../../../../../../../src/app/api/payroll/slip-figures.test.ts) cross-checks this listing against the bulk PDF.

## `GET`

Permission: `payroll:read`.

Filters: `month`, `id`, `employee_id`, `payment_status`, `salary_type`.
The query joins employee identity but reads no agreement into the slip rows.
`readSlipSalaryContexts` resolves one context per slip from the salary history; the listing then applies `salary_type` to that context. A later agreement cannot move an earlier slip between streams or duplicate a row.

- `slipFigures(row, { scheduledDA })` normalizes `basic`, `da`, and `basic_plus_da_source`. A monthly fixed DA re-splits the snapshot; Basic+DA itself does not move.
- A DA lookup failure is logged and read as zero. It must not fail the listing.
- A single-slip lookup with only `id` uses the fetched row's month for the DA lookup.

### Company-sheet projection

`?include=company-sheet` is opt-in.
It requires a valid `month` (`YYYY-MM` or `YYYY-MM-01`) before the database is touched.
The projection reads only the returned slips' employees, the month's attendance, and the month's active holidays.
It adds `company_sheet` per row and a month-level `company_sheet` meta.
A source failure keeps the recorded money and marks the missing evidence; it does not fail the listing.
The payload never contains daily attendance rows or the employee directory.

## `PUT`

Permission: `payroll:update`.

- Only payment fields are writable: `payment_status`, `payment_date`, `payment_reference`, `remarks`.
- Every field uses `COALESCE(?, column)` and `?? null`. The `?? null` prevents mysql2's "Bind parameters must not contain undefined"; the `COALESCE` preserves an omitted field.
- The prior row is read before the write, so the audit entry holds what the change displaced.
- An id that matched no row returns success and writes no audit entry.
- Audit failure is best effort; the payment update survives.

The admin Reports edit form sends `{ id, payment_status, remarks }` only. That is the contract the omitted-field test pins.

## `DELETE`

Permission: `payroll:delete`.

- Both paths run in one `withTransaction`. Before the DELETE they release the doomed slips' reserved Additional Salary lines and slip adjustments on the same connection; audit rows are written inside the transaction.
- `?all=true` first checks `findAnyLockedRun`. If any month is processing/finalized/paid, it refuses rather than strip a signed-off month. It also refuses if any doomed slip is the source of a Payroll Correction.
- If no month is locked, it reads every slip `FOR UPDATE`, deletes all, and audits each deleted row.
- `?id=` reads the slip `FOR UPDATE`, resolves its month's run, and refuses with `409` if the run is locked. A missing slip is `404`.
- A slip named by a Payroll Correction is refused: that paid source is evidence and is never deleted or detached.
- The delete itself is physical. `payroll_slips` has no soft-delete column in this path.

## Workarounds and traps

- The company-sheet projection is not a general listing mode. `include=company-sheet` without a month is `400`, even though an ordinary listing allows an omitted month.
- `basic_plus_da_source` is the normalized Basic+DA the reader should use. Do not re-derive it from the raw row after normalization.
- `PUT` is not transactional; `DELETE` is, because the reservation release, slip removal, and audit rows must land together.
- A reserved Additional Salary line must never outlive its draft slip: regeneration would otherwise skip it with no refusal.
- Bulk delete is destructive and guarded only by "no locked month anywhere". If a month is unlocked but a run exists as draft, the delete is allowed.
- Audit records are best effort. A failed audit does not roll back the payment or deletion.
- `salary_type` filtering happens in memory after the read. It is not an SQL `EXISTS` subquery.

## Existing proof

The route suite mocks `dbConnect` and asserts SQL shape and responses.
It pins the single-slip id filter, DA lookup by month, locked-month delete refusal, audit payloads, the reports edit-form binding, and the aggregate-only projection.
The salary-context suite pins stream classification and the conservative `unavailable` case.
The slip-figures suite pins listing-versus-PDF figure parity.
No test renders real PDF bytes or runs the SQL against MariaDB.

## Related context

- [Bulk PDF](../../../../../../../src/app/api/payroll/bulk-pdf/route.js) and [export sheet](../../../../../../../src/app/api/payroll/export-sheet/route.js) share the normalized figures.
- [Runs guide](../runs/README.md) owns finalize/mark-paid/reopen.
- [Company-sheet library](../../../../../../../src/lib/payroll-company-sheet.ts) owns the pure model.
