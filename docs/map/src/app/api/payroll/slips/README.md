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
- `recordedSlipComponents(row, { figures })` then reconciles `pt`, `total_earnings`, `total_deductions`, `net_pay` and `adjustment_amount` onto the row (#513): all stored amounts verbatim, February included, and the signed adjustment line is carried for every downstream reader. Stored columns are never rewritten.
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
- The write runs in one transaction locking the month's Payroll Run row, then the slip row (#514), serialising with Finalize, Reopen, and bulk mark-paid.
- Unknown statuses (`invalid_payment_status`) and unreal dates (`invalid_payment_date`) are refused `400` before any write. A slip may become/stay `paid` only while its run is locked (`409 payroll_run_not_finalized`); a paid slip cannot return to unpaid (`409 payroll_slip_paid`), and a paid regular slip also refuses a changed payment date or reference (`409 payroll_slip_paid`) while accepting an identical re-supply and a remarks-only edit. A paid slip with no supplied/recorded date is dated with the action date.
- The prior row is read before the write, so the audit entry holds what the change displaced.
- An id that matched no row returns success and writes no audit entry.
- Audit failure is best effort; the payment update survives.

The admin Reports edit form sends `{ id, payment_status, remarks }` only; a non-paid edit of that shape is the omitted-field contract the test pins.

## `DELETE`

Permission: `payroll:delete`.

- `?all=true` first checks `findAnyLockedRun`. If any month is finalized/paid, it refuses rather than strip a signed-off month. It also refuses while any slip anywhere is paid (#514), and refuses `409 payroll_slip_correction_source` if any doomed slip is the immutable source of a recorded Frappe correction.
- If no month is locked, it reads every slip before deleting, detaches applied adjustments and consumed Frappe corrections, deletes all, and audits each deleted row.
- `?id=` reads the slip, resolves its month's run, and refuses with `409` if the run is locked or the slip is paid, or `409 payroll_slip_correction_source` if a Frappe correction references it as its source. A missing slip is `404`.
- Both single and bulk delete run in one transaction, locking the slip row(s), detaching applied adjustments and consumed Frappe corrections through `detachConsumedFrappePayrollCorrections` before deletion. A failed detach rolls the delete back; the audit rows stay inside the transaction.
- Single deletion reads the row before deleting; the audit snapshot is the only remaining record.
- The delete itself is physical. `payroll_slips` has no soft-delete column in this path.

## Workarounds and traps

- The company-sheet projection is not a general listing mode. `include=company-sheet` without a month is `400`, even though an ordinary listing allows an omitted month.
- `basic_plus_da_source` is the normalized Basic+DA the reader should use. Do not re-derive it from the raw row after normalization.
- `PUT` uses one transaction with run-then-slip locks (#514). `DELETE` uses one transaction per request; correction source references (`source_slip_id`) are immutable and block deletion instead of being detached.
- Bulk delete is destructive and guarded by "no locked month anywhere and no paid slip anywhere". If a month is unlocked but a run exists as draft, the delete is allowed.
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
