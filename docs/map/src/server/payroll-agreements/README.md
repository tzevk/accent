# src/server/payroll-agreements

**Scope:** the separate `payroll_agreements` table for ADR-0040: copying previous Salary Profiles as unreviewed agreements, reviewing explicit pay terms, and resolving the effective reviewed agreement for a date. The previous `employee_salary_profile` table is read-only here and is never written.

## Entry points

- [index.ts](../../../../../src/server/payroll-agreements/index.ts) owns the command schema, reads, copy/review commands, and `resolvePayrollAgreement(connection, { employeeId, asOf })`.
- [db-schema.ts](../../../../../src/server/payroll-agreements/db-schema.ts) is a partial Drizzle mapping for `payroll_agreements` only. The forward migration owns the table definition.
- Pure terms validation and date selection live in [payroll-agreement.ts](../../../../../src/lib/payroll-agreement.ts).

## Contract

- `copy` inserts only previous profiles with no existing copy (`legacy_profile_id` is unique), preserves the raw source row in `legacy_snapshot`, and leaves `terms`, `reviewed_by`, and `reviewed_at` null. Re-running it copies nothing new and never overwrites reviewed terms.
- `review` targets one eligible agreement at its current `version`, or inserts a dated revision with `target: null`. Reviewed dates cannot move; a revision closes an open predecessor the day before it starts. Payroll-use evidence for the new source blocks a conflicting range.
- Hourly review terms must record `hourlyWageComponentCode`: the earning priced by wage × submitted Payable Hours, distinct from every stored component and never a reserved slip field. Terms stored before that field decode with the code as explicit `null`; resolution treats them as unreviewed (with a wage-component message) until a reviewer records the selection, rather than failing the whole read or guessing a code.
- Component calculation rules live in the terms JSON; no schema change to `payroll_agreements` or the legacy table is needed. A legacy component (`code`, `kind`, `amount`, `proration`) decodes unchanged. An explicit-rules component additionally records `amountKind`, a fixed amount or formula, an optional condition, all five flags, and precision (0–6); the shared schema requires the full explicit set, rejects amount/formula contradictions and reserved or duplicate codes, and validates formulas and conditions on the calculator's restricted grammar in evaluation order. Review history stores the prior terms verbatim, explicit rules included.
- Writers lock the Employee row first inside the caller's transaction. The route owns authorization and the READ COMMITTED transaction.
- `resolvePayrollAgreement` returns the pure resolution from `selectPayrollAgreement`: `reviewed`, `missing`, `unreviewed`, `ambiguous`, or `unavailable`. A failed read is `unavailable`, never a legacy fallback. The payroll calculation-input adapter (`src/server/payroll/calculation-inputs.ts`) consumes it; no route or Payroll Run wiring exists yet.

## Boundaries and decisions

- ADR-0040 (in the integration line) owns the read-only legacy table and unreviewed-copy rule.
- Copied rows keep the source eligibility: inactive or cancelled previous profiles copy as ineligible and cannot be reviewed.
- Review history appends the prior terms and dates before an edit or predecessor close, in `review_history`.

## Existing proof

- [payroll-agreement.test.ts](../../../../../src/lib/payroll-agreement.test.ts) proves the pure resolution never treats copied CTC as reviewed terms, rejects hourly terms without a wage component, and reads pre-feature hourly terms as unresolved.
- The agreements route test proves authorization, actor, validation, and refusal mapping with the IO functions faked. It does not prove MariaDB behavior; the copy/review SQL has no disposable-database run yet.
- [index.test.ts](../../../../../src/server/payroll-agreements/index.test.ts) proves the review range guard refuses dated in-range and unknown-month `payroll_agreements` payroll use and allows an out-of-range review, on a mocked connection.
