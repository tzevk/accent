# src/server/payroll/

**Scope:** supplementary Frappe-compatible pricing, reviewed-input overrides, draft adjustments, corrections, journals, and statutory/TDS review outputs. The canonical Payroll Run calculation is `src/server/payroll-drafts/` with `src/server/payroll-monthly/` and `src/server/payroll-time/`; these modules back their own `/api/payroll/*` endpoints and do not replace the run generator.

Read [ADR-0040](../../../../../docs/adr/0040-frappe-payroll-calculation-on-accent-data.md), [ADR-0036](../../../../../docs/adr/0036-effective-dated-salary-revisions.md), and [ADR-0008](../../../../../docs/adr/0008-payroll-run-lock-and-route-tree.md) before changing behavior here.

## Entry points

| File                                                                                       | Responsibility                                                                                                                   |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| [frappe-profile-terms.ts](../../../../../src/server/payroll/frappe-profile-terms.ts)       | Derives Frappe pay terms and India configuration from the canonical Salary Profile; hourly rates use the month working calendar. |
| [frappe-input-store.ts](../../../../../src/server/payroll/frappe-input-store.ts)           | Loads derived or reviewed terms, live or approved Timesheet hours, and source evidence.                                          |
| [frappe-readiness.ts](../../../../../src/server/payroll/frappe-readiness.ts)               | Maps per-Employee input failures to the run roster, including `payroll_state_missing`.                                           |
| [frappe-calendar.ts](../../../../../src/server/payroll/frappe-calendar.ts)                 | Maps the Accent working calendar and confirmed unpaid leave to payment days.                                                     |
| [frappe-generation.ts](../../../../../src/server/payroll/frappe-generation.ts)             | Batches calendar and history reads before pricing each Employee.                                                                 |
| [frappe-price.ts](../../../../../src/server/payroll/frappe-price.ts)                       | Combines pure payroll rules and projects recorded fields into the existing Payroll Slip contract.                                |
| [frappe-history.ts](../../../../../src/server/payroll/frappe-history.ts)                   | Reads submitted tax history and requires reviewed openings for gaps.                                                             |
| [frappe-statutory-files.ts](../../../../../src/server/payroll/frappe-statutory-files.ts)   | Produces EPF, ECR, ESIC, and LWF files from recorded slips.                                                                      |
| [frappe-tds-files.ts](../../../../../src/server/payroll/frappe-tds-files.ts)               | Prepares the TDS review workbook from recorded tax evidence and operator-supplied filing particulars.                            |
| [frappe-corrections.ts](../../../../../src/server/payroll/frappe-corrections.ts)           | Records later-month corrections, consumed once at submission.                                                                    |
| [frappe-submission.ts](../../../../../src/server/payroll/frappe-submission.ts)             | Submits and cancels each slip inside its own savepoint.                                                                          |
| [frappe-journal.ts](../../../../../src/server/payroll/frappe-journal.ts)                   | Builds balanced accrual and bank evidence with explicit account mappings.                                                        |
| [frappe-inputs route](../../../../../src/app/api/payroll/frappe-inputs/route.ts)           | `payroll:update` commands (`save_terms`, `approve_timesheet`) and `payroll:read` review read.                                    |
| [frappe-draft-adjustment.ts](../../../../../src/server/payroll/frappe-draft-adjustment.ts) | Draft slip line adjustment/recalculation: fingerprint, eligibility refusals, snapshot repricing, locked update + required audit. |

The [MariaDB integration probe](../../../../../src/server/payroll/frappe-mariadb.integration.test.ts) is opt-in. It uses the [local database safety contract](../../../../agents/local-database.md) to create and remove a fresh loopback database. Supply `INTEGRATION_DB_HOST`, `INTEGRATION_DB_PORT`, `INTEGRATION_DB_USER`, and `INTEGRATION_DB_PASSWORD` in the shell, then run:

```sh
ACCENT_PAYROLL_DB_TEST=1 npm run test:unit -- src/server/payroll/frappe-mariadb.integration.test.ts
```

The [Frappe source probe](../../../../../src/server/payroll/frappe-source.integration.test.ts) is also opt-in. With the sibling `../frappe-review/` checkouts and Python available, run `ACCENT_FRAPPE_SOURCE_TEST=1 npm run test:unit -- src/server/payroll/frappe-source.integration.test.ts`. It executes selected upstream HRMS and India Payroll formula methods through [scripts/payroll/frappe-source-oracle.py](../../../../../scripts/payroll/frappe-source-oracle.py); without the variable Vitest skips it and does not start Python.

## Storage

- `frappe_salary_profiles` — optional override keyed by canonical `employee_salary_profile.id`. A fresh row with non-null `terms` (matching the canonical `updated_at`) replaces the Profile-derived terms; `terms IS NULL` or a stale row falls back to the canonical Profile. `india` / `income_tax` SQL NULL inside a fresh reviewed row disables that configuration explicitly. Derived hourly terms divide monthly CTC by the pay month's calendar working days and `std_hours_per_day`; the Profile's `std_working_days` is reference-only. PT/MLWF profiles without an Employee state fail with `employee_state_missing`.
- `frappe_payroll_timesheet_approvals` — optional timesheet snapshot per Employee/month (`UNIQUE(employee_id, month)`), foreign-keyed to the reviewed profile row. When absent, the loader uses the month's live canonical `logged_activity_assignments` hours; `total_hours` and `source` keep the snapshot evidence.
- `payroll_slips.frappe_snapshot` and `frappe_submitted_at` — snapshot and optional per-slip submission markers introduced by `20261215143541_frappe_payroll_inputs` for this supplementary tooling; NULL on canonical run slips, which carry `calculation_snapshot` instead. The same migration widens `standard_working_days` to `DECIMAL(6,2)` for half holidays.

## Loader contract

`loadFrappePayrollInputs(db, month, members)` returns one input per eligible Employee. A blocker throws by default. Batch callers collect named Employee blockers; database read errors still abort:

- legacy `salary_structures` source, missing/inactive/cancelled/non-covering canonical agreement, or agreement/Employee mismatch;
- a canonical agreement whose derived terms are unusable (for example a missing or invalid monthly CTC, or PT/MLWF enabled with a blank Employee state → `employee_state_missing`);
- invalid stored override terms/configurations when a fresh reviewed row exists.

Terms and India configuration derive from the canonical `employee_salary_profile` row unless a fresh reviewed row exists. A timesheet-basis member receives `{ id: null, hours }` from the month's live canonical Logged Hours when no approved snapshot exists; an approved snapshot (`id`) takes precedence. Monthly members always return `timesheet: null`.

`terms` is the `FrappePayTerms` contract from `src/lib/payroll-frappe-components.ts` (monthly/timesheet basis, components, optional top-level formula `variables` — JSON values only, reserved calculator names rejected). `india` is the `FrappeIndiaConfig` subset from `src/lib/payroll-frappe-india.ts`; `employerWageBasis` is call-time context and is not persisted. `incomeTax` is the stored override shape `{ slab, opening?, otherIncomes?, declarationExemptionAmount?, proofExemptionAmount? }` built from `src/lib/payroll-frappe-income-tax.ts` types with band `condition` functions omitted; the calculator splits `opening` into its opening/previous figures and aggregates prior-slip evidence itself. Stored override payloads validate with exact-key Zod schemas (`parseFrappePayTerms`, `parseFrappeIndiaConfig`, `parseFrappeStoredIncomeTaxConfig`) on both save and load; reviewed overrides are never inferred from legacy amounts.

## Commands and protection

- `saveReviewedFrappeTerms` protects prior use and ambiguous history. Agreement changes invalidate a review; the version increment caused by payroll use alone does not. Audit rows record state flags only, never payloads.
- `approveFrappeTimesheet` takes employee + month only; any `hours` key is rejected by the route schema. It locks the existing `payroll_runs` row first when one exists, then the Employee mutex, resolves the covering timesheet-basis agreement (fresh reviewed terms or canonical profile), and calculates hours from `logged_activity_assignments` (Cancelled excluded, assignment employee id authoritative). Re-approval replaces the snapshot only before any slip exists for that Employee/month and while the run is not finalized/paid (`slip_exists`, `month_locked` otherwise). The response is an independent read-back of the stored row. Without an approval, the loader uses live canonical hours directly.
- `readFrappeInputReview` (GET) returns the stored agreement, stored approval, and live canonical hours for comparison; the stored approval is the payable figure.

## Related context

- Salary Profile commands and use protection: `src/lib/salary-profile-commands/`, `src/lib/salary-profile-store.ts`
- Canonical logged time: `src/lib/logged-hours.ts`, `src/lib/logged-hours-source.ts`
- Pure Frappe rules: `src/lib/payroll-frappe-components.ts`, `src/lib/payroll-frappe-india.ts`, `src/lib/payroll-frappe-income-tax.ts`
- Payroll API guide: [api/payroll](../../app/api/payroll/README.md)
- Canonical calculation engine: [server/payroll-drafts](../payroll-drafts/README.md), [server/payroll-monthly](../payroll-monthly/README.md), [server/payroll-time](../payroll-time/README.md)
