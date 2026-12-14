# src/app/projects/[id]/edit/tabs

**Scope:** the tab bodies rendered by the project edit workspace. The registry that decides whether a tab is reachable is [src/lib/project-tabs.js](../../../../../../../../src/lib/project-tabs.js); the form that owns state and saves is [EditProjectForm.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/EditProjectForm.jsx).

## Purpose

A tab is either the implementation of a canonical registry id or a historical renderer retained in the edit form. Only canonical ids can appear in the tab strip. The two detail guides below cover the implementation families:

- [Activity, schedule, team, and manhours](activity-and-team.md)
- [Documents, meetings, and commercial tabs](documents-and-commercial.md)

## Canonical tab inventory

| Registry id             | Component                                                                                                                    | Ownership                                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `project_details`       | [ProjectDetailsTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectDetailsTab.jsx)                   | Form-bound core fields and a document-master suggestion list.                                            |
| `scope`                 | [ScopeTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ScopeTab.jsx)                                     | Form-bound original and additional scope.                                                                |
| `project_activity`      | [ProjectActivityTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectActivityTab.jsx)                 | Local activity selection, assignments, and hours. `ProjectWorkPeriods` is rendered below it by the form. |
| `project_schedule`      | [ProjectScheduleTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectScheduleTab.jsx)                 | Local schedule rows and week cells.                                                                      |
| `project_team`          | [ProjectTeamTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectTeamTab.jsx)                         | Dedicated team endpoint; not part of the section save.                                                   |
| `documents_received`    | [DocumentsReceivedTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/DocumentsReceivedTab.jsx)             | Local input-document register saved as `documents_received_list`.                                        |
| `documents_issued`      | [DocumentsIssuedTab.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/DocumentsIssuedTab.tsx)                 | Local deliverables register with signature permissions.                                                  |
| `minutes_internal_meet` | [MeetingTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/MeetingTab.jsx)                                 | Local kickoff and internal meeting lists with MOM metadata.                                              |
| `project_handover`      | [ProjectHandoverTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectHandoverTab.jsx)                 | Local handover checklist.                                                                                |
| `project_manhours`      | [ProjectManhoursTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectManhoursTab.jsx)                 | Local annual manhours rows and money totals. [ClientDeploymentsPanel.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ClientDeploymentsPanel.tsx), rendered by the form above the grid outside the section fieldset, owns deployment/report writes through its endpoint. |
| `software`              | [SoftwareTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/SoftwareTab.jsx)                               | Local software list built from category, software, and version selections.                               |
| `query_log`             | [QueryLogTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/QueryLogTab.jsx)                               | Local query register.                                                                                    |
| `assumption`            | [AssumptionTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/AssumptionTab.jsx)                           | Local assumption register.                                                                               |
| `lessons_learnt`        | [LessonsLearntTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/LessonsLearntTab.jsx)                     | Local lessons register.                                                                                  |
| `discussion`            | [DiscussionTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/DiscussionTab.jsx)                           | Immediate follow-up API writes; not part of the section save.                                            |
| `quotation`             | [QuotationTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/QuotationTab.jsx)                             | Read-only quotation summary with a link to the admin quotation editor.                                   |
| `purchase_order`        | [PurchaseOrderTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/PurchaseOrderTab.jsx)                     | Canonical orders panel from `@/components/ProjectOrdersPanel`.                                           |
| `invoice`               | [InvoiceTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/InvoiceTab.jsx)                                 | Project invoice register through project invoice endpoints.                                              |
| `upload_documents`      | Inline `DocumentUpload` in [EditProjectForm.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/EditProjectForm.jsx) | Shared project document upload.                                                                          |

## Unreachable historical renderers

These files exist and are imported by the edit form, but their tab ids are not in `PROJECT_TABS` or are redirected by `TAB_ALIASES`, so the tab strip cannot select them:

| Component                                                                                                  | Legacy id         | Status                                                                                                                |
| ---------------------------------------------------------------------------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------- |
| [ActivitiesTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ActivitiesTab.jsx)         | `activities`      | Master activity checkbox table. Superseded by `ProjectActivityTab`.                                                   |
| [TeamTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/TeamTab.jsx)                     | `team`            | Aliased to `project_team`; its activity-team table is not rendered.                                                   |
| [PlanningTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/PlanningTab.jsx)             | `planning`        | Not in the registry. Its state is saved under the project-activity section if it ever changes, but no tab reaches it. |
| [DocumentationTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/DocumentationTab.jsx)   | `documentation`   | Free-text/upload document list using `input_document`; canonical input is `documents_received`.                       |
| [InputDocumentsTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/InputDocumentsTab.jsx) | `input_documents` | Aliased to `documents_received`, so this legacy inline table is not shown.                                            |
| [MeetingsTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/MeetingsTab.jsx)             | `meetings`        | Simple form-bound meeting text; canonical id is `minutes_internal_meet` with `MeetingTab`.                            |
| [CommercialTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/CommercialTab.jsx)         | `commercial`      | Simple form-bound commercial fields; no registry id exists.                                                           |
| [ProcurementTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProcurementTab.jsx)       | `procurement`     | Simple field tab; unreachable.                                                                                        |
| [ConstructionTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ConstructionTab.jsx)     | `construction`    | Simple field tab; unreachable.                                                                                        |
| [RiskTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/RiskTab.jsx)                     | `risk`            | Simple field tab; unreachable.                                                                                        |
| [CloseoutTab.jsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/CloseoutTab.jsx)             | `closeout`        | Simple field tab; unreachable.                                                                                        |

## Shared patterns

- Most tab components are controlled by the parent form. They receive values and change callbacks; they do not fetch or save their own project row.
- `DiscussionTab` is the exception: it fetches and mutates `/api/projects/[id]/followups` immediately. Import and Discussion writes therefore do not wait for Update Project. `ClientDeploymentsPanel` in the manhours tab is the same kind of exception for `/api/projects/[id]/client-deployments`, and the form renders it outside the disabled fieldset for that reason.
- `DocumentsIssuedTab` reads the deliverable category master through TanStack Query, but still stages row changes in parent state until the form saves.
- `ProjectTeamTab` is outside the form fieldset because it mutates through `/api/projects/[id]/team`. All other tab bodies sit inside a disabled `fieldset` when the section is not editable.
- Disabled controls are a UI state. The server's section and field checks are the enforcement boundary.

## Test coverage

- [DocumentsIssuedTab.test.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/DocumentsIssuedTab.test.tsx): display/edit modes, delete, status-driven signature auto-fill, permission gating, category master query.
- [ProjectManhoursTab.test.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectManhoursTab.test.tsx): explicit zero versus unavailable salary rate, partial employee-cost totals.
- [ProjectTeamTab.test.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ProjectTeamTab.test.tsx): reader controls hidden, manager controls present, last-lead replacement prompt.
- [ScopeTab.test.tsx](../../../../../../../../src/app/projects/%5Bid%5D/edit/tabs/ScopeTab.test.tsx): empty states, original-scope fallback, additional-scope add/remove.

## Traps

- The registry labels and component names are not one-to-one: `documents_received` is labelled "Input Document", `documents_issued` is "Deliverables", `minutes_internal_meet` is "Meeting", and `project_handover` is "Progress Measurement".
- `ActivitiesTab` and `ProjectActivityTab` are different features. The canonical `project_activity` tab uses the latter; the former is a dead master-list renderer.
- `TeamTab` and `ProjectTeamTab` are also different. Only `ProjectTeamTab` manages the project's team.
- A legacy id that is not in `TAB_ALIASES` does not become reachable by typing it in the URL; the form corrects an unknown active tab to the first visible tab.
- Every tab in this folder is rendered inside the edit form's single Update Project save unless it is Discussion, Project Team, or the client-deployment panel inside Project Manhours.

## Related context

- [Activity, schedule, team, and manhours](activity-and-team.md)
- [Documents, meetings, and commercial tabs](documents-and-commercial.md)
- [Edit workspace](../README.md), [view workspace](../../README.md), and [tab registry](../../../../../../../../src/lib/project-tabs.js).
