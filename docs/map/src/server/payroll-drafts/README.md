# src/server/payroll-drafts

**Scope:** draft Payroll Slip generation for an explicit monthly or hourly Pay Basis agreement (issue #510): the monthly/hourly previews combined once with overtime, allowances, recoveries, advances, statutory amounts and tax into slip fields plus a version-1 `calculation_snapshot`, and stale-draft comparison for readiness/finalize (#514). Traced signed adjustments from paid slips (#515) resolve here when no seam value is supplied and price once into the later month. Decision: [ADR-0010 amendment](../../../../../docs/adr/0010-hours-logged-pay-basis.md) under ADR-0039/ADR-0040.

## Entry points

| File | Responsibility |
| --- | --- |
| [calculate.ts](../../../../../src/server/payroll-drafts/calculate.ts) | Pure `calculatePayrollDraft`: preview combination, allowances/recoveries/adjustments once, built-in statutory + income-tax rules, snapshot v1, time fingerprint, `findStalePayrollEmployees`/`staleReasonForSlip` |
| [index.ts](../../../../../src/server/payroll-drafts/index.ts) | `loadPayrollDraftCalculation` (classified time + pending payroll adjustments on the caller's executor + roster profile) and `loadStalePayrollEmployees` (current fingerprints/pending adjustments + pure comparison) |
| [calculate.test.ts](../../../../../src/server/payroll-drafts/calculate.test.ts) | Worked examples with independent literals: monthly proration, hourly split, overtime on top, once-only allowances/recoveries, PF/PT amounts, named statutory/tax blockers, stale reasons in priority order |
| [index.test.ts](../../../../../src/server/payroll-drafts/index.test.ts) | Loader composition over the mocked classified-time seam; stale loading for current, legacy and re-termed slips |

Callers: `src/utils/payroll-calculator.js` (single/batch/all generation and preview), `src/app/api/payroll/_lib/payroll-run.js` (readiness `stale_employees`), and Finalize (#514) through `loadStalePayrollEmployees`.

## Rules

- Pay comes only from explicit Pay Basis terms: monthly earnings prorated by payable days, or hourly wage × regular minutes + overtime rate × overtime minutes (480-minute daily split). CTC is never a fallback; legacy/conflicting/missing terms block by name.
- Overtime is priced once: on top of monthly earnings, or replacing the hourly wage for overtime minutes. Allowances (bonus when included, incentive, other allowances not already a component), recoveries (loan, advance, other deductions) and signed adjustments each enter the totals once. Loss of pay is never deducted twice — payable days and priced minutes already carry it.
- Statutory cases without evidence block instead of pricing zero: unsupported PF wage ceiling, June/December MLWF with no amount, retention/insurance applicable with no amount, and contract income tax with no recorded percentage (explicit zero is valid). A supplied `statutory`/`incomeTax` result (#511/#512) replaces the built-in stage wholesale; a supplied signed `adjustments` list (#515, including explicit `[]`) replaces the pending-adjustment resolution below.
- Signed adjustments (#515): when no adjustments are supplied, the loader resolves the employee's pending `payroll_adjustments` rows for the month (`applied_slip_id IS NULL`, id order) on the caller's executor; a failed read blocks as `payroll_adjustments_unavailable`. Each prices once as a signed earning; snapshot items carry `{adjustment_id, original_slip_id, target_month, reason, created_by}` and the signed sum persists as slip column + snapshot total `adjustment_amount` (already inside gross/total_earnings, never added again by readers, never in `other_deductions`). The generation transaction marks the priced rows applied to the inserted slip; explicit regeneration detaches the replaced slip's rows first so the replacement re-prices each once. Preview loads pending rows read-only and marks nothing.
- Blocked drafts price nothing. Ready drafts persist the full v1 snapshot (`pay_terms`, previews, `time_evidence.fingerprint`, components, statutory, tax, totals) in `payroll_slips.calculation_snapshot`; readers never reprice from it.
- Stale reasons, in priority order: `missing_snapshot`, `snapshot_version_unsupported`, `agreement_changed`, `terms_changed`, `adjustments_changed`, `time_changed`. A time or adjustment load that fails leaves only that check undone. `adjustments_changed` fires when a pending adjustment id is absent from the snapshot's traced items (a correction recorded after pricing); paid slips are frozen and never stale for adjustments.

## Boundaries and traps

- The loader prices from the locked roster member's profile, not a re-resolved agreement, so generation and the frozen roster agree by construction.
- Classified time is loaded per employee on the caller's executor (Timesheet Report inputs via the shared pool reads); generation stays sequential inside the run-lock transaction.
- Explicit regeneration (`{employee_id, month, regenerate:true}`) replaces a draft slip only after the new draft prices ready; paid slips and locked runs are never touched.

## Related context

- [ADR-0010 amendment](../../../../../docs/adr/0010-hours-logged-pay-basis.md), [ADR-0039](../../../../../docs/adr/0039-payroll-uses-agreed-pay-bases.md), [ADR-0040](../../../../../docs/adr/0040-frappe-payroll-calculation-on-accent-data.md); [payroll-monthly guide](../payroll-monthly/README.md); [payroll-time guide](../payroll-time/README.md); [payroll API guide](../../app/api/payroll/README.md).
- Glossary: Pay Basis, Monthly earnings, Hourly wage, Payable Days, Payroll Slip.
