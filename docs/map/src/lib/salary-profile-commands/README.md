# src/lib/salary-profile-commands

**Scope:** the Salary Profile command core and the payroll-authorized timeline read. Commands write dated agreements; the read composes timeline, use evidence, basis hours, and leave usage. Routes and UI live outside this folder.

## Purpose

Salary changes are explicit operations, not an upsert. The core validates the request, takes the per-Employee lock, checks retained history and payroll-use evidence, then writes the agreement, any range adjustments, the timeline version, and a required audit row. The caller owns the transaction.

## Entry points

- [index.ts](../../../../../src/lib/salary-profile-commands/index.ts) is the public barrel. It exports `runSalaryCommand`, `readSalaryTimeline`, and the published types.
- [commands.ts](../../../../../src/lib/salary-profile-commands/commands.ts) implements `create-initial`, `correct`, `revise`, and `cancel`.
- [timeline-read.ts](../../../../../src/lib/salary-profile-commands/timeline-read.ts) builds `SalaryTimelineDto`.
- [internal.ts](../../../../../src/lib/salary-profile-commands/internal.ts) holds the setting whitelist, parsers, state read, and shared selection helpers.
- [types.ts](../../../../../src/lib/salary-profile-commands/types.ts) publishes the request/response shapes consumed by the route, editor, and contention harness.

## Command contract

| Operation        | Current rule                                                                                                                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create-initial` | Fails when an eligible agreement exists. A history-free Employee may start mid-month only on the verified joining date. With history, the start must be a month boundary no earlier than the current month. |
| `correct`        | Edits one unused agreement in place and keeps its id. Only Current or Scheduled agreements are eligible. Previous, cancelled, inactive, used, or ambiguous-candidate agreements are read-only.              |
| `revise`         | Inserts a successor at a future month boundary. It copies supported settings, never legacy gross fields. A revision cannot start before its predecessor or skip a scheduled successor.                      |
| `cancel`         | Cancels only an unused Scheduled agreement. It retains cancellation evidence and reconnects predecessor coverage.                                                                                           |

Every command carries `expected_timeline_version`; mismatch returns `stale_version`. A positive authenticated actor id is required, and `context.now` is a test seam, never a request field.

## Boundaries and decisions

- **One write-path read order.** `readCommandState` locks Employees ascending, then reads salary timelines, canonical agreements, legacy agreements, and use evidence `FOR UPDATE`. See [salary-profile-store.ts](../../../../../src/lib/salary-profile-store.ts).
- **Supported settings are a whitelist.** `SETTING_SPECS` defines types, ranges, and two-decimal limits. `gross`, `gross_salary`, and `contract_amount` are read-only legacy references. `pl_used` and `pl_balance` are live attendance usage. Stored computed totals are never written.
- **India statutory evidence is explicit and additive (#511).** `employment_state`, `employee_gender`, `date_of_birth`, `eps_member`, `contribute_on_actual_pf_wage`, `is_person_with_disability`, `lwf_exempted`, `pt_exempted` and the existing `pf_wage_ceiling` (`15000` period ceiling / `actual`) are whitelisted settings copied on revision like other settings. They carry no defaults and are never inferred from CTC or earnings; missing evidence blocks only the affected payroll draft by name (see payroll-drafts guide). Writes normalize supported `employment_state` and `employee_gender` case/whitespace to the canonical vocabulary enforced by the `employee_salary_profile` hardening CHECK constraints, preserve blank/`null` as nullable, and reject unsupported values as `invalid_input` before SQL. Revisions normalize copied statutory values the same way.
- **Pay Basis terms are explicit and additive (#504).** `pay_basis` (`monthly`/`hourly`), `monthly_earnings` and `hourly_wage` are whitelisted settings. The basis is independent of Salary Type; a chosen basis requires only its amount, the other basis amount is cleared, and no-basis/no-amount is the legacy agreement. `resolveProvidedPayTerms` merges provided terms over the target (explicit clears send `null`) and refuses cross-field conflicts before any write, under the same dated-revision and payroll-use protection. Amounts are never inferred from CTC or legacy references. Reads project `pay_terms` (`complete`, `missing_fields`, `conflicting_fields`) per agreement.
- **CTC is required.** `employer_cost` accepts zero but rejects missing, negative, non-finite, out-of-range, and more than two decimals. Daily hours must be finite, positive, one decimal at most, and within the column range.
- **Used means protected.** Exact use, ambiguous use for the month, unknown-month history, and displaced coverage all refuse. A change that would alter an ambiguous month's coverage is refused even when the target row is untouched.
- **Billing-closed deputation months are protected like payroll use (#521).** After the post-use checks, each operation plain-reads `client_billing_closes` joined to the Employee's deployments in the same transaction and refuses (`protected` / `billing_closed`) only when the change alters that month's agreement coverage or writes the agreement covering it. Untouched closed months do not block. No Payroll Run or project lock is taken here: the Employee lock from `readCommandState` is already held, and billing close cannot commit its close row for this Employee until this transaction ends, so the plain read is decisive without inverting the run -> project -> employee order.
- **Range planning is limited.** Only the immediate predecessor and successor are adjusted when an agreement is inserted, moved, or cancelled. Rows outside that neighbourhood keep their recorded ranges.
- **Audit is required.** `recordPayrollAudit(..., { required: true })` runs in the same transaction. A rejected audit throws, so the caller rolls back the whole operation.
- **No transaction ownership.** The core never begins, commits, rolls back, or releases a connection. Database failures reject; business conflicts return `ok: false` with no writes.

## Timeline read

- `readSalaryTimeline` returns the Employee identity, timeline version, permissions, use summary, basis, leave usage, all agreements, and the current canonical/legacy selection.
- Basis hours are working days × the selected agreement's `std_hours_per_day`. Working days come from `getWorkingDaysForMonth`. Missing or invalid hours disclose `unavailable`.
- Leave usage comes from `employee_attendance_summary` for the as-of Leave Year (April to March) and the selected month.
- Actions are derived from classification, use, ambiguity, permission, and whether the agreement is the latest. A historical `asOf` does not make an ended agreement writable again; current classification is evaluated at the server date too.
- The read requires Payroll authorization at the route. It does not require or imply `employees:*`.

## Workarounds and traps

- A current agreement that started in an earlier month cannot be moved. A current agreement can only be corrected within the current month.
- A scheduled correction cannot move into an earlier month or use a mid-month start.
- `cancel` reconnects the predecessor to the successor, or opens the predecessor when there is no successor.
- Canonical ambiguity blocks the operation before legacy fallback is consulted.
- The ambiguity check protects plausible candidates even when the candidate's dates would not move.
- `readSalaryTimeline` reports legacy agreements as read-only and separate from the canonical selection.
- The route must pass the authenticated session actor. Do not accept an actor id from the body.

## Related context

- [salary-profile-commands.test.ts](../../../../../src/lib/salary-profile-commands/salary-profile-commands.test.ts) covers corrections, revisions, cancellation, initial setup, unknown-month blocking, explicit Pay Basis terms (both bases, legacy rows, protected revisions), statutory state/gender vocabulary normalization and rejection, and the read DTO.
- [ADR-0036](../../../../../docs/adr/0036-effective-dated-salary-revisions.md) owns dated revisions, payroll-use protection, and READ COMMITTED isolation.
- [Salary Profiles rollout](../../../../../docs/app/payroll/salary-profiles-rollout.md) covers cutover and verification gaps.
- [Salary workspace design](../../../../../docs/app/payroll/salary-profiles-design.md) describes the approved editor behaviour.
