# src/lib/payroll-slip-salary

**Scope:** the recorded/confirmed Salary Profile context that Payroll Slip readers attach to a slip. It resolves agreement identity, Salary Type stream, and one profile-derived Basic fallback. It never writes.

## Purpose

A Payroll Slip must name the agreement it was priced from, or say why it cannot. New slips carry recorded provenance. Legacy slips have none, so the reader resolves the one agreement that covered the slip's own month anchor. It never picks the latest row, the first row, or a future agreement.

## Entry points

- [index.ts](../../../../../src/lib/payroll-slip-salary/index.ts) exports `readSlipSalaryContexts` and `slipMatchesSalaryTypeFilter`.
- `readSlipSalaryContexts` performs two batched agreement reads for the whole input list. It preserves input order and starts no transaction.
- Each result has a `state`: `recorded`, `confirmed`, `unavailable`, or `ambiguous`. `disclosures` names every reason a value could not be established.

## Resolution order

| Step                                     | Rule                                                                                                                                                                                                |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Recorded provenance                      | A valid `salary_profile_id` plus `salary_profile_source` wins, even when that agreement no longer covers the month or was later cancelled.                                                          |
| Recorded row missing                     | The result stays `unavailable` and discloses `recorded_agreement_missing`. Another covering agreement is not substituted.                                                                           |
| Recorded row owned by another Employee   | The result stays `unavailable` and discloses `recorded_agreement_employee_mismatch`.                                                                                                                |
| Recorded `payroll_agreements` source     | Recognised and preserved, but never resolved against the legacy tables: the result stays `unavailable` and discloses `recorded_agreement_unsupported_source`, with no profile-derived Basic (#501). |
| Half-written provenance                  | One provenance field without the other is `incomplete_recorded_provenance`, not permission to guess.                                                                                                |
| Legacy slip                              | Resolve the single active canonical agreement at `max(month start, joining date)`. Ambiguity wins over any fallback.                                                                                |
| Legacy fallback                          | Only an uncovered canonical period may use one covering `salary_structures` row.                                                                                                                    |
| Existing Employee already at month start | The anchor is the month start. A rate edit mid-month does not reprice them.                                                                                                                         |
| Mid-month joiner                         | The anchor is the joining date. A joining date after the slip month blocks the period with `joining_after_slip_month`.                                                                              |

## Salary Type and Basic

- The stream is `contract` when the resolved type is `contract`; otherwise it is `payroll`.
- A recorded slip `salary_type` is the strongest source. Otherwise the agreement supplies it; a blank type defaults to `monthly`.
- `figure_basic` is the one profile-derived Basic fallback, read in this order: canonical `basic`, canonical `basic_plus_da`, then a unique covering legacy `basic_salary`.
- A stored zero is not evidence. The fallback skips zero and reports `component_basic_unavailable` when nothing usable remains.
- The filter keeps an unresolved legacy slip in the Payroll stream. `contract` and exact type filters require positive evidence.

## Workarounds and traps

- The two agreement reads are sequential because mysql2 commands queue on one connection. A caller may run this inside its own transaction.
- Recorded identities are looked up by id and source across the whole batch. Deduplicate and bound the input at the call site; this module does not paginate.
- Duplicate rows for the same agreement id are not ambiguous. The period resolver deduplicates by agreement id.
- The module does not calculate CTC or pay. It returns `figure_basic` for `slipFigures`; money stays a snapshot ([ADR-0009](../../../../../docs/adr/0009-payroll-slip-figures-are-the-snapshot.md)).
- A downstream reader must not join the current profile into a historical slip. Use this context or the slip's stored columns.
- `slipMatchesSalaryTypeFilter` treats a null filter as "keep everything". A blank string is also null.

## Consumers

- [slips route](../../../../../src/app/api/payroll/slips/route.js)
- [bulk PDF route](../../../../../src/app/api/payroll/bulk-pdf/route.js)
- [employee PDF route](../../../../../src/app/api/me/payslips/pdf/route.js)
- [export sheet route](../../../../../src/app/api/payroll/export-sheet/route.js)

## Related context

Parent guide: [src/lib](../README.md).

- [slip-salary-context.test.ts](../../../../../src/lib/payroll-slip-salary/slip-salary-context.test.ts) pins provenance, ambiguity, anchoring, and stream filtering.
- [ADR-0001](../../../../../docs/adr/0001-payroll-salary-profile-canonical.md) owns the canonical/legacy split.
- [ADR-0036](../../../../../docs/adr/0036-effective-dated-salary-revisions.md) owns dated revisions and payroll-use protection.
- [Payroll operator guide](../../../../../docs/app/payroll/operator-guide.md) explains the workspace.
