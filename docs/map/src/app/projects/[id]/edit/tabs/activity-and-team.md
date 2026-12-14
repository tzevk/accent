# src/app/projects/[id]/edit/tabs

**Scope:** the project tabs that edit activities, the schedule, the project team, and monthly manhours. This guide covers both the canonical implementations and the unreachable legacy activity/team/planning renderers.

## Project Activity

[ProjectActivityTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectActivityTab.jsx) edits `project_activities_list`.

- It fetches `/api/activity-master` itself and uses that data for sub-activity suggestions.
- The Add Activities selector reads the parent's `functions` tree. Selection keys combine function and activity ids. Already-added activities are disabled, a discipline header can select all filtered children, and Add appends only the checked activity rows.
- Rows are grouped by `discipline` or `function_name`; activities without one are grouped as `Manual / Other`. Each assignment is a separate table row, and the activity/sub-activity cells span those rows.
- Team Members come only from `projectTeamMembers`. The member picker excludes existing assignees; it does not offer the global user list. This matches the membership boundary: activity assignment must not silently add a team member.
- Per-assignment fields are `qty_assigned`, `start_date`, `due_date`, `status`, and `remarks`. Status values are `Not Started`, `In Progress`, `Completed`, and `On Hold`; an overdue, non-completed due date gets a red style.
- Ending edit calls `handleDoneEditing`. If the typed sub-activity is missing from the activity master, the tab posts it to `/api/activity-master/subactivities` and refreshes the master. This is a master-data write from the tab, not a project save.
- The tab shows a planned/actual hour summary from the parent callbacks and links each assignee to `/users/<id>/activity`.

When the section is editable, [EditProjectForm.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/EditProjectForm.jsx) also renders `ProjectWorkPeriods` below this tab. That component is the work-period log with its own API and assignment modal. It is not the same thing as the activity rows in this tab.

## Schedule

[ProjectScheduleTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectScheduleTab.jsx) edits `project_schedule_list`.

- Week columns are built from the project's start and end dates by `buildProjectWeeks`. Without a usable range, the tab shows the plain table fallback and asks for Project Start Date and Project End Date in Project Details.
- The Gantt grid has a legend. Marking a previously empty week applies the selected legend and fills a blank discipline from the legend label.
- Editing a week cell derives the row's start and end dates from the first and last marked week. Editing either date recomputes the marked weeks.
- The lock flag is stored with the schedule as `{ locked, rows }`. The lock button is available with project content edit; the Add Row control and every schedule field require schedule-section edit and an unlocked schedule.
- Rows also carry serial number, activity description, discipline, unit/quantity, time required, completion status, and remarks. Dat lists are populated from the explicit activities in the parent.

The parent auto-fills schedule rows once when the schedule is empty and project activities exist. It derives the row label from the activity/sub-activity, the earliest assignment start, the latest due date, summed quantity, and a completion status. Assigned activities produce `Ongoing`; all-complete assignments produce `Yes`. The auto-fill never overwrites a non-empty schedule.

## Project Team

[ProjectTeamTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectTeamTab.jsx) manages membership.

- Readers see the team and stored roles but no add, role-select, or remove controls. Managers get the Add Team Member search, a role select per member, and remove.
- Adding uses the available global users not already on the team. Roles are fixed to the eight values in `TEAM_ROLES`, including `Project Lead`.
- Team mutations go to `/api/projects/[id]/team` through the parent. They never enter the Update Project section save.
- Removing or demoting the final Project Lead opens a replacement prompt unless `canClearFinalLead` permits clearing the lead. The prompt lists current team members except the target. The server validates the locked team; typed refusal errors appear in the prompt.

The test [ProjectTeamTab.test.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectTeamTab.test.tsx) pins the reader/manager difference and the replacement prompt.

## Project Manhours

[ProjectManhoursTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectManhoursTab.jsx) edits `project_manhours_list`.

- A row represents one team member or external team member. `employee_id` is the employee option id or `team:<member.id>` for someone without an employee profile.
- Rows from internal employees come from `employeesWithRates`, matched to `projectTeamMembers` by employee id, employee code, email, or name. Unmatched team members, vendors, and external accounts appear as manual rows with `rate: 0`, `salary_type: 'custom'`, and `is_external_team_member: true`.
- Columns are Team Member, Salary Type, RT/HR (Employee), RT/HR (Company), April through March, Total Hrs, Employee Cost, Company Billing, P&L, and Actions.
- Month display order is fiscal-year April to March. Storage keys remain `jan` through `dec`; always map by key, never by column position.
- Total hours is the sum of the month values. Employee Cost is total hours times `rate_employee`; Company Billing is total hours times `rate_client`; P&L is billing minus employee cost. All arithmetic uses `@/lib/money`; display converts to a number only at the boundary.
- A stored employee rate of `0` is known and renders `₹0.00`. A blank or invalid rate renders `—`, and the employee-cost total is labelled `Partial`. The total excludes unknown rows rather than treating them as zero. This distinction is pinned by [ProjectManhoursTab.test.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectManhoursTab.test.tsx).
- Selecting a monthly employee asks the parent to fetch attendance hours and replaces the month map with the fetched values. The row remains editable.
- External/manual rows default to an explicit 0 employee rate, so their zero cost is an explicit value, not the missing-rate disclosure.

The parent owns rate resolution and attendance fetch. The full row shape, legacy normalization, and money rules are in [the Manhours implementation note](../../../../../../../app/projects/tabs/ProjectManhoursTab.md).

Above that grid, [ClientDeploymentsPanel.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ClientDeploymentsPanel.tsx) records Client Deployments separately (#519): project staff create a deployment (employee, start month, optional end month) and record the client's hours per explicit work month, including 0; HR users with `payroll:update` confirm each report. Every expected month is listed as missing, unconfirmed or confirmed, with status in words rather than colour alone. The panel never renders wages, employee cost, client rates or margin, and it does not touch `project_manhours_list` or the legacy rows. The edit form renders it for the manhours tab outside the disabled section fieldset, like Project Team below, because its writes go immediately to `/api/projects/[id]/client-deployments` rather than through the Update Project save and HR confirmation follows `payroll:update`, not section edit; editing confirmed hours there clears the confirmation and requires fresh HR confirmation, and hours for a month whose Payroll Run is finalized or whose client billing is closed cannot be recorded, edited or confirmed (the first close freezes the shared hours, #521). The module contract and lock order live in [client-deployments.ts](../../../../../../../../src/server/client-deployments.ts) and [ADR-0041](../../../../../../../adr/0041-separate-deputation-billing-receipts-and-payouts.md).

Next to it, [DeputationBillingPanel.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/DeputationBillingPanel.tsx) owns client billing rates and the Finance billing close (#521) and, since #522, the client payment receipt for the selected work month: billing readers see the recorded receipt date/reference or that none is recorded yet, while only Finance (`permissions.record`, the same gate as the close) sees date/reference entry, and only once billing has closed. The form has no amount or part-payment field — a full receipt only — and its copy and success notice state that recording the receipt does not pay the employee; HR pays eligible deputation slips through its separate payout. Recording a receipt never changes the billing amounts in the panel, and none of this touches the legacy `project_manhours_list` grid below.

## Unreachable legacy activity tabs

- [ActivitiesTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ActivitiesTab.jsx) is a master checkbox grid with searchable sub-activities. It mutates the same `projectActivities` state as the canonical editor, but no registry id selects it.
- [TeamTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/TeamTab.jsx) is an older activity-team table with required/actual hours, dates, manhours, and cost. Its id aliases to `project_team`, so it is not rendered; the canonical project team is [ProjectTeamTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectTeamTab.jsx).
- [PlanningTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/PlanningTab.jsx) is an activity-planning table. It is not in the registry. Its `planningActivities` state is included in the project-activity section snapshot, but no visible tab changes it.

## Traps

- The activity editor fetches the master itself while the parent already supplies `functions`. A master refresh can make the tab's sub-activity list newer than the parent tree.
- The activity selector adds only top-level activities. Sub-activities are added by editing the activity and typing a name; missing names are created in the master immediately.
- The schedule's locked flag is part of the schedule section. Losing section edit access prevents changing both cells and the lock through the fieldset.
- Manhours months are fiscal-year ordered for people, calendar-keyed for data. Do not reorder a saved object by column position.
- The legacy `TeamTab` computes totals with `parseFloat` in the parent; do not copy that arithmetic into a live path. Use `src/lib/money.ts`.
- The activity-tab summary counts assignments, not distinct team members; the footer's member count de-duplicates user ids separately.

## Related context

- [Tab inventory](README.md) and [documents/commercial tabs](documents-and-commercial.md).
- [Edit workspace](../README.md), [view workspace](../../README.md), and [project tab registry](../../../../../../../../src/lib/project-tabs.js).
- [Manhours implementation note](../../../../../../../app/projects/tabs/ProjectManhoursTab.md) and [ADR-0034](../../../../../../../adr/0034-project-membership-lead-policy-and-explicit-scopes.md).
