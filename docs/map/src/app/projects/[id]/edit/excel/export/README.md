# src/app/projects/[id]/edit/excel/export

**Scope:** the client-side ExcelJS export used by the project edit header.

## Purpose

Build one workbook from the project's tab data. Two entry points exist: export all supported tabs, or export one selected tab. The export is a browser download; no server endpoint is involved.

## Entry points

- [buildPayloads.js](../../../../../../../../../src/app/projects/%5Bid%5D/edit/excel/export/buildPayloads.js) assembles sheet columns and rows from current form state.
- [exportWorkbook.js](../../../../../../../../../src/app/projects/%5Bid%5D/edit/excel/export/exportWorkbook.js) writes the workbook and triggers the download.
- [sheetUtils.js](../../../../../../../../../src/app/projects/%5Bid%5D/edit/excel/export/sheetUtils.js) applies the shared logo, header, border, freeze, and width formatting.
- The callers are `handleExportProjectTabsExcel` and `handleExportSingleSheetExcel` in [EditProjectForm.jsx](../../../../../../../../../src/app/projects/%5Bid%5D/edit/EditProjectForm.jsx).
- The inverse path is [importWorkbook.js](../../../../../../../../../src/app/projects/%5Bid%5D/edit/excel/import/importWorkbook.js).

## Sheets

`getExportSheetPayloads` always builds seven payloads; the writer skips a payload only when it is absent.

| Key                | Sheet title      | Rows                                                                            |
| ------------------ | ---------------- | ------------------------------------------------------------------------------- |
| `input_documents`  | Input Documents  | Input document list, one row each                                               |
| `scope`            | Scope            | Three field/value rows: scope of work, additional scope, deliverables           |
| `project_activity` | Project Activity | One row per assigned user; one placeholder row when an activity has no assignee |
| `documents_issued` | Document Issued  | Deliverables register, one row each                                             |
| `query_log`        | Query Log        | Query rows                                                                      |
| `assumption`       | Assumption       | Assumption rows                                                                 |
| `discussion`       | Discussion       | Follow-up rows fetched from the API                                             |

Discussion rows are fetched at export time from `/api/projects/<id>/followups`. A failed fetch becomes an empty list. The sheet is still created with its headers.

Activity rows repeat the activity's discipline, name, and description for each assignee, then add the resolved member name, assignment description, quantity, start, due date, status, and notes. Member names are resolved from `allUsers`, then `userMaster`, then `projectTeamMembers`, then the raw id. An activity without assignees exports blank member fields and a default `Not Started` status.

The export does not include manhours, documents received, meetings, handover, software, schedule, team roster, or invoice data.

## Workbook construction

- ExcelJS is loaded dynamically inside each export call.
- The logo fetch is optional. `/accent-logo.png` is embedded when it loads; a fetch or FileReader error is ignored.
- Each sheet gets a title in A1, project name in A2, project code/id in A3, a styled header row at row 4, and frozen rows above the data.
- Column widths are estimated from the longest string and clamped between 12 and 45 characters.
- The full workbook writes a sheet for every key in `EXPORT_TAB_OPTIONS` that has a payload, in that fixed order.
- The single-sheet export requires the selected key to exist and throws `Invalid sheet selected` otherwise.
- The download filename uses the project code when present, otherwise the id, with non-alphanumeric characters replaced by `_`. The full workbook is `<project>_project_tabs_<YYYY-MM-DD>.xlsx`; a section is `<project>_<sheet>_<YYYY-MM-DD>.xlsx`. The date tag is UTC.

## Traps

- The export tab list exists twice: `EXPORT_TAB_OPTIONS` in [exportWorkbook.js](../../../../../../../../../src/app/projects/%5Bid%5D/edit/excel/export/exportWorkbook.js) and another copy in `EditProjectForm.jsx` that drives the selector. Add a sheet in both places.
- The full export silently skips a tab whose payload is missing; it does not fail. A missing header in the exported workbook usually means the payload key drifted.
- Discussion export is a live request. It can differ from the rows the editor last loaded, and a network failure produces an empty Discussion sheet without warning.
- Date formatting in payloads uses `toISOString().split('T')[0]`, so a local date near midnight can move by one day.
- The activity sheet can inflate row count because it expands assignments. An activity with three assignees is three rows, not one.
- `autoFitColumns` counts characters, not rendered width. Long unbroken values can still overflow despite the 45-character clamp.
- Export buttons are not permission-disabled. Anyone who can open the edit page can export the data currently loaded there.
- The logo position uses column 7, row 0; it is a visual overlay and does not affect the used range.

## Related context

- [Import guide](../import/README.md) and [edit workspace](../../README.md).
- [Tab inventory](../../tabs/README.md) for the screen data that feeds these sheets.
- [Repository map](../../../../../../../../../README.md) and [coding rules](../../../../../../../../../CODING_STANDARDS.md).
