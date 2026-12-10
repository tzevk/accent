# src/app/projects/[id]/edit/excel/import

**Scope:** the client-side Excel reader that stages project tab rows from a workbook.

## Purpose

Read an `.xlsx` file into the edit form's local tab state. Most imported data waits for Update Project; Discussion rows are posted immediately.

## Entry point

[importWorkbook.js](../../../../../../../../../src/app/projects/%5Bid%5D/edit/excel/import/importWorkbook.js) exports `importProjectWorkbook({ file, form, allUsers, userMaster, projectTeamMembers, id })`. The edit form calls it from the hidden Import Excel input.

## Sheet recognition

1. ExcelJS is loaded dynamically and the file is read as an array buffer.
2. Worksheet names are normalized to lower-case underscore keys.
3. The header row is the row among the first 20 with the most non-empty cells.
4. Headers are normalized the same way, so `Document No`, `document-no`, and `Document_No` all become `document_no`.
5. Rows below the header become objects; fully empty rows are skipped.

Only known normalized worksheet names are read. Every other sheet is ignored.

## Imported sheets

| Worksheet          | Result                                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `input_documents`  | Replaces `inputDocumentsList`; a row survives only with a description. Category defaults to `lot`; lot/sub-lot share one source field.     |
| `scope`            | Merges `scope_of_work`, `additional_scope`, and `deliverables` into a new form object. `deliverables` also updates `list_of_deliverables`. |
| `project_activity` | Groups rows by discipline, activity, and activity description; each team-member row becomes an assignment.                                 |
| `document_issued`  | Replaces `documentsIssued`; a row survives with a document name or number.                                                                 |
| `query_log`        | Replaces `queryLog`; a row survives with a query description.                                                                              |
| `assumption`       | Replaces `assumptions`; a row survives with an assumption description.                                                                     |
| `discussion`       | Posts each valid row to `/api/projects/<id>/followups` immediately and counts successes.                                                   |

The export writes the deliverable sheet as `Document Issued`, which normalizes to `document_issued`; the plural `documents_issued` is not a recognized import key. The export's `Input Documents`, `Project Activity`, `Query Log`, `Assumption`, and `Discussion` names normalize to the keys above.

## Activity grouping

Activity rows use the key `<discipline>__<activity>__<activity_description>`. Rows with the same key append assignments to one activity.

- A member name is looked up in `allUsers`, then `userMaster`, then `projectTeamMembers`.
- A matched member uses its `id` as `user_id`; an unmatched non-empty name is stored as the raw `user_id`.
- Empty member names produce no assignment.
- Status defaults to `Not Started`; notes read from `notes` or `remarks`.

The imported local activity rows use generated ids and replace the current activity list after the caller applies the result.

## Dates and values

`toIsoDate` accepts an existing `YYYY-MM-DD` string or any value `Date` can parse, then emits the UTC date. An invalid date becomes an empty string. A required discussion topic or date causes that row to be skipped.

## Save boundary

Except for Discussion, the import only replaces local state. The edit form alerts that the sheets were imported and tells the user to review and click Update Project. A later section save writes the staged values through the normal project section paths.

Discussion has no staging step: `importDiscussions` posts each row as it is encountered. A failed request is swallowed and the successful count simply excludes it.

## Traps

- The import does not validate categories, statuses, or numeric fields. Invalid values are carried into form state and are only rejected, if at all, by the later section API.
- User matching is by display name. A renamed or duplicate person resolves to the wrong id, or to the raw name when unmatched. The raw name is not a stable user key.
- Generated row ids use `Date.now() + Math.random()`. They are local keys only; they are not database ids.
- The reader has no transaction. A malformed sheet can leave some local lists replaced and not others.
- The caller disables Import without project content edit. The function itself does not check permission.
- Manhours, documents received, meetings, handover, software, schedule, and team roster are not imported from this workbook.
- Header names must match the normalized export names. Adding a column to the export does not make older files import it, and a renamed export header silently drops the field.

## Related context

- [Export guide](../export/README.md) and [edit workspace](../../README.md).
- [Tab inventory](../../tabs/README.md) for the local state these results feed.
- [Repository map](../../../../../../../../../README.md) and [coding rules](../../../../../../../../../CODING_STANDARDS.md).
