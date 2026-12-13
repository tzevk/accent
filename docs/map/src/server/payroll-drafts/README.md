# src/server/payroll-drafts

**Scope:** draft Payroll Slip generation for an explicit monthly or hourly Pay Basis agreement (issue #510): the monthly/hourly previews combined once with overtime, allowances, recoveries, advances, statutory amounts and tax into slip fields plus a version-1 `calculation_snapshot`, and stale-draft comparison for readiness/finalize (#514). Decision: [ADR-0010 amendment](../../../../../docs/adr/0010-hours-logged-pay-basis.md) under ADR-0039/ADR-0040.

## Entry points

| File | Responsibility |
| --- | --- |
| [calculate.ts](../../../../../src/server/payroll-drafts/calculate.ts) | Pure `calculatePayrollDraft`: preview combination, allowances/recoveries/adjustments once, built-in statutory + income-tax rules, snapshot v1, time fingerprint, `findStalePayrollEmployees`/`staleReasonForSlip` |
| [statutory.ts](../../../../../src/server/payroll-drafts/statutory.ts) | Built-in India statutory pricing (#511): PF period ceilings (₹15,000 to 2026-09-16, ₹25,000 from 2026-09-17, day-weighted split month) with EPS member/age-58 rules, ESI on the Basic+DA wage with full-cycle coverage, state Professional Tax slabs (Maharashtra February ₹300, women/senior exemptions, periodic states block), state Labour Welfare amounts/frequencies, HR evidence model + fingerprint. Pinned to upstream India Payroll 16.3.0 (2026-12-04) |
| [index.ts](../../../../../src/server/payroll-drafts/index.ts) | `loadPayrollDraftCalculation` (classified time on the caller's executor + roster profile) and `loadStalePayrollEmployees` (current fingerprints + pure comparison) |
| [calculate.test.ts](../../../../../src/server/payroll-drafts/calculate.test.ts) | Worked examples with independent literals: monthly proration, hourly split, overtime on top, once-only allowances/recoveries, PF/PT amounts, named statutory/tax blockers, stale reasons in priority order |
| [index.test.ts](../../../../../src/server/payroll-drafts/index.test.ts) | Loader composition over the mocked classified-time seam; stale loading for current, legacy and re-termed slips |

Callers: `src/utils/payroll-calculator.js` (single/batch/all generation and preview), `src/app/api/payroll/_lib/payroll-run.js` (readiness `stale_employees`), and Finalize (#514) through `loadStalePayrollEmployees`.

## Rules

- Pay comes only from explicit Pay Basis terms: monthly earnings prorated by payable days, or hourly wage × regular minutes + overtime rate × overtime minutes (480-minute daily split). CTC is never a fallback; legacy/conflicting/missing terms block by name.
- Overtime is priced once: on top of monthly earnings, or replacing the hourly wage for overtime minutes. Allowances (bonus when included, incentive, other allowances not already a component), recoveries (loan, advance, other deductions) and signed adjustments each enter the totals once. Loss of pay is never deducted twice — payable days and priced minutes already carry it.
- Statutory cases without evidence block instead of pricing zero: PF/ESI with no recorded Basic+DA component (`pf_wage_base_missing`/`esi_wage_base_missing`), unsupported PF wage ceiling, Professional Tax with no recorded employment state (`pt_state_missing`), an unsupported PT state, half-yearly/yearly PT states needing cumulative period evidence (`pt_periodic_evidence_missing`), June/December MLWF with no amount or state, retention/insurance applicable with no amount, and contract income tax with no recorded percentage (explicit zero is valid). HR records employment state, gender, date of birth, EPS membership, disability, PF wage election and PT/LWF exemptions on the Salary Profile to resolve these. Employer contributions are recorded but never subtracted from net pay. Income tax is priced separately (#512). A supplied `statutory`/`incomeTax` result or signed `adjustments` (#515) replaces its built-in stage wholesale, independently of the others.
- Blocked drafts price nothing. Ready drafts persist the full v1 snapshot (`pay_terms`, previews, `time_evidence.fingerprint`, components, statutory, statutory_evidence with its fingerprint and PF/ESI/PT/LWF breakdown, tax, totals) in `payroll_slips.calculation_snapshot`; readers never reprice from it.
- Stale reasons, in priority order: `missing_snapshot`, `snapshot_version_unsupported`, `agreement_changed`, `terms_changed`, `statutory_changed`, `time_changed`. A #510-era snapshot without `statutory_evidence` reads as `statutory_changed` (review/regenerate explicitly; never repriced). A time load that fails leaves only the time check undone.

## Boundaries and traps

- The loader prices from the locked roster member's profile, not a re-resolved agreement, so generation and the frozen roster agree by construction.
- Classified time is loaded per employee on the caller's executor (Timesheet Report inputs via the shared pool reads); generation stays sequential inside the run-lock transaction.
- Explicit regeneration (`{employee_id, month, regenerate:true}`) replaces a draft slip only after the new draft prices ready; paid slips and locked runs are never touched.

## Related context

- [ADR-0010 amendment](../../../../../docs/adr/0010-hours-logged-pay-basis.md), [ADR-0039](../../../../../docs/adr/0039-payroll-uses-agreed-pay-bases.md), [ADR-0040](../../../../../docs/adr/0040-frappe-payroll-calculation-on-accent-data.md); [payroll-monthly guide](../payroll-monthly/README.md); [payroll-time guide](../payroll-time/README.md); [payroll API guide](../../app/api/payroll/README.md).
- Glossary: Pay Basis, Monthly earnings, Hourly wage, Payable Days, Payroll Slip.
