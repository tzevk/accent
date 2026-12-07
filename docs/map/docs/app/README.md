# docs/app/

**Scope:** product and feature documentation grouped by application area: leads, payroll, projects, reports, and tickets.

These documents describe behavior, operating procedures, and research. They do not override the code, the [coding standards](../../../../CODING_STANDARDS.md), the [glossary](../../../../GLOSSARY.md), or an accepted [decision record](../adr/README.md).

## Folder guides

| Folder                          | What it owns                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| [leads/](leads/README.md)       | The Lead workspace, legacy review, activity log, queues, conversion, and the authenticated HTTP harness.       |
| [payroll/](payroll/README.md)   | Pay formula, run lifecycle, Salary Profiles workspace, migration, and external payroll research.               |
| [projects/](projects/README.md) | Project access policy, view/edit conformity, the Manhours tab, and platform comparison.                        |
| [reports/](reports/README.md)   | Company expenditure, employee-cost and billing reports, Lead outcomes, and the supporting accounting research. |
| [tickets/](tickets/README.md)   | Resend email setup and the unimplemented delivery-webhook plan.                                                |

## Read by status, not by filename

Several documents are current operating guides; others are approved designs, research notes, change records, or plans.

- An **operator guide** describes what to do now.
- An **implementation** document describes shipped behavior and names source files.
- A **design or specification** can be approved without being implemented. Check its status line and the current source.
- A **research note** supports a future decision. It is not a decision.
- A **plan note** records proposed work. A listed item does not prove implementation.
- A dated **status banner** can be stale. The current tree wins.

Known status mismatches are called out in each folder guide. Do not generalize them into "docs are always stale"; verify the specific claim.

## Boundaries

- [Documentation index](../../../README.md) is the published entry point and groups guides by task.
- [ADR index](../adr/README.md) owns accepted decisions and amendments.
- [Agent workflow guides](../agents/README.md) own verification and local database procedure.
- [Repository map](../../README.md) owns file-level navigation; these product docs own workflow and intent.

## Traps

- A route or screen described here may be permission-gated or temporarily hidden. Check the named source before assuming discoverability.
- File paths in older documents may use `migrations/*.js` or retired directories. Current migrations live under `drizzle/`.
- Historical verification records state what ran on a date. They are not a current pass.
- Do not copy a rule from one feature guide into another. Link the owning guide or decision instead.

## Related context

- [Explanations](../explanations/README.md) hold deeper system write-ups and historical investigations.
- [Plans and follow-ups](../todo/README.md) hold proposals, roadmaps, and audits.
- [Coding standards](../../../../CODING_STANDARDS.md) own implementation and verification requirements.
