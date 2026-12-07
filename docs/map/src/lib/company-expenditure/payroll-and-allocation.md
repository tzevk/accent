# src/lib/company-expenditure/payroll-and-allocation

**Scope:** recorded employee cost, its Project attribution, the freeze at Payroll Finalize, reviewed historical reconstruction, and append-only allocation revisions.

This subsystem implements [ADR-0016](../../../../../docs/adr/0016-project-employee-cost-from-recorded-payroll.md).
The monthly reconciliation consumes its result.
The Payroll Slip, Payroll Run, payment status, and reopen rules are outside this folder and stay untouched.

## Files

| File                                                                                                        | Responsibility                                                                                             |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| [`payroll.ts`](../../../../../src/lib/company-expenditure/payroll.ts)                                       | Allocation rule, month hours, recorded-versus-estimated interpretation, freeze, salary evidence, drilldown |
| [`reconstruction.ts`](../../../../../src/lib/company-expenditure/reconstruction.ts)                         | Proposal and review of a historical allocation for a legacy finalized slip                                 |
| [`allocation-revisions.ts`](../../../../../src/lib/company-expenditure/allocation-revisions.ts)             | Versioned correction of a frozen allocation, history read, close guard registration                        |
| [`payroll-draft.test.ts`](../../../../../src/lib/company-expenditure/payroll-draft.test.ts)                 | Draft and unknown-state oracles, salary gaps, close warnings                                               |
| [`payroll-roster-report.test.ts`](../../../../../src/lib/company-expenditure/payroll-roster-report.test.ts) | Saved-roster, legacy-roster, and freeze-identity oracles                                                   |

## Allocation rule

`allocateEmployerCost(amount, lines)` is the one attribution rule.

- Merge duplicate destinations, drop non-positive hours, and order by Project id with No project last.
- Floor every exact share to the cent.
- Distribute leftover cents by largest remainder. Break ties by larger hours, then canonical order.
- Return shares that sum exactly to the slip's `employer_cost`, plus the applied rounding adjustment.
- With no Logged Hours, a non-positive total, or a negative slip amount, return the whole amount as `no_logged_hours`.

Every read of recorded cost comes from frozen shares.
Every estimate runs the same rule on the month's Logged Hours.

## Month interpretation — `loadPayrollMonth`

The month is `draft`, `saved`, or `unavailable`.

- `draft`: no locked run. Population comes from the live Payroll Run Roster, limited to people with salary, slip, or hour evidence. Estimates are allowed.
- `saved`: the run is `finalized` or `paid` and a saved validated roster exists. Population is that roster plus actual slips and frozen allocations.
- `unavailable`: a locked legacy run predates the roster snapshot. Only actual slips, allocations, and hours appear.

Recorded cost requires a Payroll Slip, a latest frozen allocation, and a locked run.
A locked month is never re-priced from today's Salary Profile.
A missing profile, ambiguous profile, missing CTC, invalid CTC, or unavailable salary stays unknown, never zero.
A locked slip without an allocation keeps its `slip_amount` but has no Project attribution.
Work by someone outside the saved finalized roster stays visible as hours with unknown cost.
Recorded hours come from the frozen shares, so a later timesheet edit does not move recorded cost.

## Freeze — `freezeMonthAllocations`

Payroll Finalize calls this inside its own transaction.
For each slip it reads the next version, prefers the saved roster's identity and pay stream, allocates the slip's employer cost, and appends:

1. one `payroll_employee_allocations` row with `kind='finalization'`;
2. one `payroll_employee_allocation_shares` row per destination;
3. one `payroll_allocation_events` row with command `frozen`.

The unique slip-and-version key refuses a competing freeze.
The module never writes `payroll_slips` or `payroll_runs`.

## Reconstruction — `reconstruction.ts`

A reconstruction exists for a finalized slip with no saved allocation.

- `proposeAllocationReconstruction` requires a locked run, an open month, no existing allocation, and no pending proposal.
- It stores the recorded employer cost, the month's hours, the shares, an evidence snapshot, and explicit limitations (`timesheet_missing`, `hours_without_project`).
- The proposal is pending. It is never counted as cost.
- `reviewAllocationReconstruction` requires the proposal version and records a reason when supplied. Approval re-checks the open month and the lock, copies the reviewed shares into a `kind='reconstruction'` allocation, appends one `reconstructed` journal row, and marks the proposal approved.
- What the reviewer saw is what freezes. A later timesheet edit cannot move it.
- Lock order is latest proposal row, then slip row, then allocation decision. Keep it.

## Allocation revisions — `allocation-revisions.ts`

A revision corrects attribution without changing the slip amount.

`reviseEmployeeAllocation`:

1. locks the Payroll Slip;
2. reads the latest allocation `FOR UPDATE` and checks `expectedVersion`;
3. requires a `finalized` or `paid` run;
4. runs every registered allocation mutation guard;
5. validates each line as positive hours for a live Project or `null` for No project, with no duplicate destination;
6. re-runs `allocateEmployerCost` and refuses to persist a total that does not reconcile to the slip;
7. appends the next version with `kind='revision'`, its shares, and one `revised` event carrying the previous and corrected figures.

The selected version is always the highest version. History is read-only and states whether each version reconciles.
`registerAllocationMutationGuard` is the seam: [`close.ts`](../../../../../src/lib/company-expenditure/close.ts) registers the closed-month refusal there. A closed month rejects the revision before any write.

No reconstruction, revision, or freeze writes a Payroll Slip or changes pay.

## Tables touched

`payroll_slips`, `payroll_runs`, `payroll_run_rosters`, `payroll_employee_allocations`, `payroll_employee_allocation_shares`, `payroll_allocation_events`, `payroll_allocation_reconstruction_proposals`, `payroll_allocation_reconstruction_shares`, `logged_activity_assignments`, `users`, `projects`.

Hours come through the shared Logged Hours helpers, not a private query.
Salary evidence comes through the shared Payroll Run Roster and `calculatePayroll`.

## Traps

- Do not re-price a locked month from live salary, even when the live profile is missing or ambiguous.
- Do not count a pending or rejected reconstruction. Only the approved freeze is recorded cost.
- Do not attach an approved reconstruction summary after a later revision or re-finalization replaced its allocation.
- Do not trust the request order of allocation lines. The rule sorts destinations and ties canonically.
- Do not treat a duplicate-key race as a server error. It is a version conflict or pending conflict.
- Do not change attribution through a financial revision. `revisions.ts` refuses payroll targets with `use_allocation_revision`.

## Proof

`payroll-draft.test.ts` drives the real month read with a fixture database.
It proves that unknown is not zero and that estimates stay out of recorded cost.
It also proves frozen cost survives profile removal, salary gaps stay explicit, and payroll gaps are close warnings rather than blockers.
`payroll-roster-report.test.ts` proves saved-roster membership and locked-run behavior, legacy roster disclosure, mid-month contract pricing, and that freeze uses the saved identity and pay stream.
Route tests for Payroll Finalize call the freeze seam; the report route tests cover the published payload.
