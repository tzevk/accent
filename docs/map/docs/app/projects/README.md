# docs/app/projects/

**Scope:** project access policy, project screen conformity, the Manhours tab, and platform research.

Three documents describe implemented project behavior; the platform comparison is research only. The shared tab registry is the current source for navigation, so older per-page tab lists are historical.

## Entry points

| Document                                                                                       | Status and use                                                                                                                                            |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Project permissions design](../../../../../docs/app/projects/permissions-design.md)           | Approved and implemented in #410. Owns membership, lead policy, explicit scopes, commercial boundary, team lifecycle, and migration acceptance scenarios. |
| [View/edit conformity](../../../../../docs/app/projects/view-edit-conformity.md)               | Change record for aligning view mode to edit mode. Dated 2026-10-06; its tab-list section was superseded by the shared `PROJECT_TABS` registry.           |
| [Project Manhours tab](../../../../../docs/app/projects/tabs/ProjectManhoursTab.md)            | Current implementation note for row shape, legacy normalization, attendance auto-fill, FY display, money arithmetic, and dead code.                       |
| [Project platform comparison](../../../../../docs/app/projects/project-platform-comparison.md) | **Research note, not a decision.** ERPNext, Odoo, Deltek Vantagepoint, and PIM were compared from source and docs; no product was installed.              |

## Boundaries and decisions

- [ADR-0034](../../../../../docs/adr/0034-project-membership-lead-policy-and-explicit-scopes.md) records why membership, lead policy, and explicit scopes are separate. The design document owns the section matrix.
- Project Team membership grants workspace access. Activity assignment alone does not, and must not silently add a member.
- Explicit Read, Update, Assign, Close, and Delete scopes are independent. Update does not imply Assign, and financial or commercial permissions stay separate.
- Every read and write path checks the target project, section, and field rights. Hidden controls are not enforcement.
- Current policy permits clearing the final Project Lead with explicit `assign` scope or super-admin authority (`canClearFinalLead`). Lead-only authority requires a different current member as replacement.
- `src/lib/project-tabs.js` is the canonical tab registry; both view and edit import it. A tab id in neither the registry nor the employee subset is an unreachable legacy branch.

## Workarounds and traps

- The Manhours tab displays April–March while `monthly_hours` keys stay `jan…dec`. Map by key, never by column position.
- `project_manhours_list` loads from annual rows, month-grouped rows, or legacy flat rows. Saves always write the annual shape. The month-grouped creation helpers in `EditProjectForm.jsx` are unreachable.
- Money math uses `src/lib/money.ts`; `parseFloat` and native operators on money are forbidden. Row and grand totals share one reducer.
- Monthly-salary rows call `GET /api/attendance?employee_id=&year=` and replace `monthly_hours` with attendance-derived values. The result stays editable.
- The conformity document's "known follow-ups" are still open observations: `overflow-x-hidden` defeats `sticky` on both pages, and dead `hidden=` panels remain for symmetry.
- The comparison's "current source" claims are dated to its 2026-11-17 read. Recheck the registry before citing a tab as reachable.
- Do not read the comparison as approval to replace the project workspace. It explicitly leaves parity unproven.

## Related context

- [ADR index](../../adr/README.md) groups project and security decisions.
- [Project Activity and Work Periods](../../../../../docs/app/reports/timesheet-implementation.md) consume the same activity data.
- [Repository map](../../../README.md) locates project pages, tabs, and APIs.
- [Documentation index](../../../../../docs/README.md) lists the project guides and their known implementation status.
