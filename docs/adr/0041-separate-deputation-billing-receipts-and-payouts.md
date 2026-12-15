# Separate deputation billing, receipts and payouts

**Status: accepted. Implemented under #517–#523 (integration branch `integration/517-contract-payments`); no production rollout yet.**

Keep one Payroll Run and one Payroll Slip per employee and work month. Separate client billing close, client payment receipt, deputation payout and regular payroll payment. HR can record the original month's slip before a client pays, but cannot record the deputation payout until Finance confirms full receipt. Regular payroll must not wait for, or pay out, deputation slips.

## Work and rates

- Office Contract Pay is the agreed monthly amount. Prorate by calendar days covered by the contract in a partial month. Attendance does not reduce it, and overtime is not added automatically. Contract-to-Payroll conversions take effect on the first of a month.
- An employee in either pay stream can have one Client Deployment per calendar month, with no office work mixed into that month. Record the project, employee, start month and optional end month. Expect a report for each active month.
- Project staff record the client's hours for the work month. HR confirms them before either side closes. Missing hours block the affected slip; a confirmed zero does not. Client-Confirmed Hours include approved overtime. Do not add internal time or apply the office overtime rule again.
- Deputation Pay is confirmed hours times the employee's hourly wage from the dated Salary Profile. Client billing uses the same hours times the client rate for that employee's assignment. The two rates change independently from the first of a month. Accent retains the difference; it is not a fixed fee. Ignore the legacy Project Manhours salary-type label when calculating these amounts.
- Record statutory exemptions explicitly. Conflicting statutory settings require HR review; neither the assignment nor the formula implies an exemption. Only users with payroll access can see employee rates, cost and margin. Project staff can maintain hours and client rates without seeing wages.

## Close, receipt and payout

- Finance closes billing separately by project and work month, using HR-confirmed hours and the applicable client rates. Closing freezes the billing figures and does not create an invoice. A missing client rate blocks billing, not slip generation; do not show missing billing or margin as zero.
- Until either payroll or billing closes, an hours correction requires fresh HR confirmation and refreshes affected drafts. Once either closes, do not edit the shared hours or reprice historical amounts. Reject rate revisions into closed periods. Use separate manual payroll and billing adjustments for later corrections.
- Finance records full client receipt for the project and work month with a date and reference. A slip can await client payment after payroll finalization. Receipt makes the slip eligible for a separate HR payout action; it does not mark the employee paid. Confirmed zero-hour slips need no receipt. Partial receipts are out of scope.
- Preserve legacy rows. Confirm the work year before using hours and rates for open periods. DEP-006's saved values are valid inputs once their work months are identified. Already-paid or billed months are for reconciliation only; do not recreate payments or bills.

## Relationship to earlier decisions

This design retains [ADR-0008](0008-payroll-run-lock-and-route-tree.md)'s single monthly run and [ADR-0009](0009-payroll-slip-figures-are-the-snapshot.md)'s recorded amounts. It adds exceptions to [ADR-0040](0040-frappe-payroll-calculation-on-accent-data.md)'s attendance and daily-hour pricing: office Contract Pay follows contract dates, and deputation uses client-confirmed monthly hours. The #517–#523 implementation carries the exceptions above; payroll, billing and payout behavior outside them is unchanged.
