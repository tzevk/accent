# src/server/payroll-drafts

**Scope:** draft Payroll Slip generation for an explicit monthly or hourly Pay Basis agreement (issue #510): the monthly/hourly previews combined once with overtime, allowances, recoveries, advances, statutory amounts and tax into slip fields plus a version-1 `calculation_snapshot`, and stale-draft comparison for readiness/finalize (#514). Decision: [ADR-0010 amendment](../../../../../docs/adr/0010-hours-logged-pay-basis.md) under ADR-0039/ADR-0040.

## Entry points

| File | Responsibility |
| --- | --- |
| [calculate.ts](../../../../../src/server/payroll-drafts/calculate.ts) | Pure `calculatePayrollDraft`: preview combination, allowances/recoveries/adjustments once, built-in statutory rules, income tax (supplied result, explicit percentage, or the #512 slab engine over `incomeTaxEvidence`), snapshot v1, time + tax-evidence fingerprints, `findStalePayrollEmployees`/`staleReasonForSlip` |
| [index.ts](../../../../../src/server/payroll-drafts/index.ts) | `loadPayrollDraftCalculation` (classified time + resolved tax evidence on the caller's executor + roster profile), `resolvePayrollIncomeTaxEvidence`/`readPayrollTaxOpening`/`savePayrollTaxOpening` (period slips plus the HR opening row), and `loadStalePayrollEmployees` (current fingerprints + pure comparison) |
| [india-income-tax.ts](../../../../../src/server/payroll-drafts/india-income-tax.ts) | Pinned India Payroll slab engine (#512, upstream India Payroll `a9918501` / HRMS `1b2d7e03`, verified against sibling `../frappe-review` india-payroll `6af2054e` / hrms `5853ecbd`): annual tax with relief, marginal relief, surcharge and cess, projected over remaining sub-periods; missing/unavailable figures block instead of defaulting |
| [db-schema.ts](../../../../../src/server/payroll-drafts/db-schema.ts) | Drizzle mapping for `payroll_tax_openings` (one HR opening row per employee per tax period) |
| [calculate.test.ts](../../../../../src/server/payroll-drafts/calculate.test.ts) | Worked examples with independent literals: monthly proration, hourly split, overtime on top, once-only allowances/recoveries, PF/PT amounts, named statutory/tax blockers, the pinned midyear slab case (₹23,120), relief-limit zero, April period boundaries, stale reasons in priority order |
| [index.test.ts](../../../../../src/server/payroll-drafts/index.test.ts) | Loader composition over the mocked classified-time seam; executor-resolved tax evidence, `income_tax` alias precedence, stale loading for current, legacy, re-termed and re-evidenced slips |
| [india-income-tax.test.ts](../../../../../src/server/payroll-drafts/india-income-tax.test.ts) | Pinned upstream worked examples: midyear projection, rebate/marginal-relief thresholds, surcharge with marginal relief and cess, payment-days spreading, missing-vs-explicit-zero evidence |

Callers: `src/utils/payroll-calculator.js` (single/batch/all generation and preview), `src/app/api/payroll/_lib/payroll-run.js` (readiness `stale_employees`), and Finalize (#514) through `loadStalePayrollEmployees`.

## Rules

- Pay comes only from explicit Pay Basis terms: monthly earnings prorated by payable days, or hourly wage × regular minutes + overtime rate × overtime minutes (480-minute daily split). CTC is never a fallback; legacy/conflicting/missing terms block by name.
- Overtime is priced once: on top of monthly earnings, or replacing the hourly wage for overtime minutes. Allowances (bonus when included, incentive, other allowances not already a component), recoveries (loan, advance, other deductions) and signed adjustments each enter the totals once. Loss of pay is never deducted twice — payable days and priced minutes already carry it.
- Statutory cases without evidence block instead of pricing zero: unsupported PF wage ceiling, June/December MLWF with no amount, retention/insurance applicable with no amount, and contract income tax with no recorded percentage (explicit zero is valid). A supplied `statutory`/`incomeTax` result (#511/#512) or signed `adjustments` (#515) replaces the built-in stage wholesale.
- Income tax (#512), in priority order: supplied `incomeTax`/`income_tax` result, the profile's explicit TDS percentage (explicit zero valid), a reviewed period exemption (`exempt` evidence; a selected slab overrides it), then the slab engine over resolved period evidence. With none of those explicit decisions the draft blocks as `income_tax_evidence_missing` — missing evidence never silently prices zero tax, for any basis. The loader resolves evidence from the HR opening row (`payroll_tax_openings`, per tax period) plus recorded slips in the period before the draft month, summing slips after the opening's through-month; months with neither cover block as `income_tax_history_missing`, and missing/unavailable opening figures, unknown slabs and not-yet-effective slabs block by name. Slab evidence engages only when an opening row exists or a prior slip was slab-priced or deducted tax. The snapshot `income_tax` records the method, slab, period, opening/current/full-cycle figures, annual tax breakup figures and `evidence_fingerprint`; slip columns stay `tds`/`tds_percentage`. Engine semantics verified against the sibling `../frappe-review` checkouts (india-payroll `6af2054e` `install.py` + `income_tax_utils.py`, hrms `5853ecbd` slab doctype); the pinned commit objects are not in those clones — see the header in `india-income-tax.ts`.
- Blocked drafts price nothing. Ready drafts persist the full v1 snapshot (`pay_terms`, previews, `time_evidence.fingerprint`, components, statutory, tax, totals) in `payroll_slips.calculation_snapshot`; readers never reprice from it.
- Stale reasons, in priority order: `missing_snapshot`, `snapshot_version_unsupported`, `agreement_changed`, `terms_changed`, `income_tax_changed`, `time_changed`. A time load that fails leaves only the time check undone; a failed tax-evidence read fingerprints as unavailable evidence, so the draft reads `income_tax_changed` instead of silently passing.

## Boundaries and traps

- The loader prices from the locked roster member's profile, not a re-resolved agreement, so generation and the frozen roster agree by construction.
- Classified time is loaded per employee on the caller's executor (Timesheet Report inputs via the shared pool reads); generation stays sequential inside the run-lock transaction.
- Explicit regeneration (`{employee_id, month, regenerate:true}`) replaces a draft slip only after the new draft prices ready; paid slips and locked runs are never touched.

## Related context

- [ADR-0010 amendment](../../../../../docs/adr/0010-hours-logged-pay-basis.md), [ADR-0039](../../../../../docs/adr/0039-payroll-uses-agreed-pay-bases.md), [ADR-0040](../../../../../docs/adr/0040-frappe-payroll-calculation-on-accent-data.md); [payroll-monthly guide](../payroll-monthly/README.md); [payroll-time guide](../payroll-time/README.md); [payroll API guide](../../app/api/payroll/README.md).
- Glossary: Pay Basis, Monthly earnings, Hourly wage, Payable Days, Payroll Slip.
