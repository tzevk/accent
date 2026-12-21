# src/app/api/admin/cash-vouchers/

**Scope:** cash-voucher list/create/edit/delete, number preview, and the printable voucher document. These handlers fund petty cash; they are not the petty-cash spending register.

## Entry points

| File                                                                                              | Contract                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [route.js](../../../../../../../src/app/api/admin/cash-vouchers/route.js)                         | `GET` paginated list, stats, and voucher rows. `POST` creates a voucher with its funding mirror. `DELETE` soft-deletes by `?id=`.                                                        |
| [[id]/route.js](../../../../../../../src/app/api/admin/cash-vouchers/[id]/route.js)               | Single voucher `GET`; `PUT` edits and updates the funding mirror; `DELETE` soft-deletes the voucher and its mirror.                                                                      |
| [download/route.js](../../../../../../../src/app/api/admin/cash-vouchers/download/route.js)       | Half-A4 HTML paper voucher on the top half of an A4 portrait page with a 20mm left binder margin; `?print=true` auto-prints and `?secondId=...` adds another voucher in the bottom half. |
| [next-number/route.js](../../../../../../../src/app/api/admin/cash-vouchers/next-number/route.js) | Preview of the next `C-MM/NNN` number for the current month.                                                                                                                             |

The UI consumers are [admin/cash-voucher/page.jsx](../../../../../../../src/app/admin/cash-voucher/page.jsx), [new/page.jsx](../../../../../../../src/app/admin/cash-voucher/new/page.jsx), and [edit/[id]/page.jsx](../../../../../../../src/app/admin/cash-voucher/edit/[id]/page.jsx).

## Boundaries and decisions

- **Authorization differs by route.** CRUD uses `getCurrentUser` plus a manual gate: super admin, or `user.role.code === 'admin'`. `next-number` requires only an authenticated session. Download uses `ensurePermission(cash_voucher, read)`. The CRUD gate is not a `cash_voucher:*` permission check.
- **Funding is one event.** A voucher and its `petty_cash_expenses` funding credit are inserted, updated, or removed together through `ensureFundingMirror`. The unique funding identity makes a retry update the same row ([ADR-0021](../../../../../../../docs/adr/0021-petty-cash-funding-and-spending.md)).
- **Spending protects its funding.** `loadVoucherGuard` locks the voucher row for the mutation. `voucherRegisterRefusal` refuses deletion while spending exists and refuses a total below the spending drawn from it. Spending capture locks the same row, so the check cannot race.
- **Closed months freeze vouchers.** Edit and delete check `isMonthClosed` for both the stored and requested voucher date and return `409 month_closed` ([ADR-0024](../../../../../../../docs/adr/0024-closed-financial-month-freezes-figures.md)).
- **Deletion is soft.** Both routes set `cash_vouchers.isDelete = 1` and soft-delete only the `entry_kind = 'funding'` mirror row. Spending rows remain.
- **The print document is self-contained.** It mirrors the physical cash-cheque voucher grid with no external assets. Deleted vouchers return 404, and the same voucher cannot fill both halves. Its layout is computed from A4 geometry: 4mm top/right/bottom margins and a 20mm left binding margin (12mm ISO 838 hole centre + 3mm radius + 5mm clearance), a 186mm × 140.5mm framed voucher with 4mm clear on each side of the half-page cut, and columns/rows summing to the 179mm × 134.5mm content box (10.5mm body rows). The stored total drives the amount in words as `Rs ... Only`; `?secondId=...` stacks a different voucher 8mm below, filling the 289mm printable height, and the toolbar lists up to 200 other active vouchers to add. A dotted **Cut here** guideline marks the 148.5mm page centre. The frame border stays in print and the words cell keeps its padding.

## Numbering

Two formats coexist:

- `POST /cash-vouchers` generates `CV-0001` style numbers when the body omits `voucher_number`, using `FOR UPDATE` on the newest active `CV-%` row and five bounded retries on duplicate-key races.
- `GET /cash-vouchers/next-number` reads `C-MM/NNN`-style numbers for the current month and returns the next one.

The create page fetches the second format and sends it back, so a user-created voucher normally keeps `C-MM/NNN`. The `CV-` generator is the fallback for clients that omit a number. Treat both as live formats; do not "unify" one without migrating stored numbers.

## Workarounds and traps

- Number generation and the voucher insert share one transaction, because a pre-transaction read let two creates mint the same number.
- `POST` accepts a caller-provided `voucher_number`; the duplicate-key retry path is skipped in that case.
- `PUT` checks the closed month twice: the prior voucher date and the requested date. A voucher cannot move out of, or into, a closed month.
- The list filters `(isDelete IS NULL OR isDelete = 0)`; the `[id]` update path uses the same predicate. Keep that soft-delete convention.
- Stats count `approved` and `paid` amounts, but the table's allowed statuses are not enforced here.
- `next-number` requires only an authenticated session, unlike voucher CRUD. Its output is a number preview, not a reservation.

## Existing proof

No route test exists for this folder.
The document renderer, money columns, escaping, and computed print geometry are covered by `src/lib/cash-voucher-print.test.ts`.
The funding, guard, and refusal behavior is covered by the shared `src/lib/company-expenditure` suites and by the petty-cash route contract, not by a cash-voucher lock test.

## Related context

- [Petty-cash expenses](../petty-cash-expenses/README.md) owns spending, funding summaries, and the spending guard.
- [Cash-voucher operator steps](../../../../../../../docs/README.md#cash-vouchers) describe the screen and print flow.
- [Company expenditure implementation](../../../../../../../docs/app/reports/company-expenditure-implementation.md) explains funding versus spending in the report.
