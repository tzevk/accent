# src/server/payroll-statutory-evidence

**Scope:** durable reviewed statutory payroll evidence for ADR-0040: dated company settings, dated employee eligibility, and reviewed opening figures in three additive tables. The previous `employee_salary_profile` table is never read or written here, and recorded Payroll Slips are read only.

## Entry points

- [index.ts](../../../../../src/server/payroll-statutory-evidence/index.ts) owns the command schema, the three reads, and `runStatutoryPayrollEvidenceCommand(connection, command, actorId)`.
- [db-schema.ts](../../../../../src/server/payroll-statutory-evidence/db-schema.ts) is a partial Drizzle mapping for the three evidence tables only. The forward migration owns the definitions.
- Pure terms validation and date selection live in [statutory-payroll-evidence.ts](../../../../../src/lib/statutory-payroll-evidence.ts). The reconciliation builder and caller-owned reader live in [statutory-inputs.ts](../../../../../src/server/payroll/statutory-inputs.ts).

## Contract

- `reviewCompanySettings` records dated Payroll Settings toggles for one caller-supplied `companyKey`; the module never invents or resolves a company identity.
- `reviewEmployeeEligibility` records one Employee's dated statutory elections (EPF applicability, actual-wage election, disability flag, LWF exemption, employment state, VPF election). Joining/relieving dates and gender keep their `employees` source and are read by the statutory-inputs reader, not restated here.
- `reviewOpeningFigures` records reviewed opening figures for one fiscal year. Each figure names the payroll months it covers; amounts are decimal strings and `null` asserts nothing.
- Reviewed dates and the opening fiscal year cannot move. A new dated revision closes a single open predecessor the day before it starts. Every edit appends the prior state to `review_history` and bumps `version`.
- Opening writes refuse same-figure coverage overlap, a second other-incomes assertion for the fiscal year, coverage outside the fiscal year, and tax-deducted coverage over a month with a recorded Payroll Slip.

## Boundaries and decisions

- Writers lock the Employee row first inside the caller's transaction (company commands lock the company's evidence rows). The authorized route is [statutory-evidence](../../app/api/payroll/salary-profile/README.md) under Salary Profiles; it owns the transaction (`SALARY_WRITE_ISOLATION`) and passes only the session actor.
- There is no copy flow: Accent records no dated statutory toggles or elections today, so every row this module writes is reviewed at insert. Unreviewed rows remain representable (review-pair check constraints, mirroring `payroll_agreements`) for a future copy source.
- Legacy `employees.stat_*` flags and `employees.state` (a postal address) are never treated as dated statutory evidence.
