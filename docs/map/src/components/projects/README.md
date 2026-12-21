# src/components/projects

**Scope:** project-detail contribution panels that are shared across Project tabs.

## Entry points

| File                                                                                        | Role                                                                                                                                             |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| [ProjectMemberDetails.tsx](../../../../../src/components/projects/ProjectMemberDetails.tsx) | Tab panel for assumptions, discussions, query log, and lessons learnt. Props: `projectId`, `activeSection`, `projectTeamMembers`, `currentUser`. |

## Boundaries and decisions

- Existing entries are fetched from `/api/projects/:id/member-details` and rendered read-only. The form only appends one new entry with `POST` to the same route.
- `activeSection` maps to four fixed sections. A null value renders nothing; the parent tab controls which section is visible.
- The required field differs per section: `assumption_description`, `description`, `query_description`, or `what_was_new`. Validation focuses that control and announces the message through its field error.
- The contributor label comes from `currentUser.full_name` or `username`; it is explanatory copy only. The POST body carries only the section and entry, so the server owns attribution.
- Team-member options for the discussion's responsible person are deduplicated labels from `projectTeamMembers`. External Team Members are labelled `External — name (vendor)` (falling back to `Vendor` when the vendor name is absent); internal members keep their name. No member id is sent; the form submits the label.
- Save success prepends the returned entry, resets only the active section's form, and leaves other section drafts intact.

## Workarounds and traps

- Each section has its own draft record under `forms`. Switching tabs therefore preserves unsaved text. If the requirement changes to discard on tab switch, change this state shape.
- The load effect ignores a response after unmount. The save path does not use an abort controller; a late response still prepends, so do not double-submit.
- `fieldRefs` is a single map keyed by field name. Because only one section renders at a time, field names from different sections can coexist without collision.
- The panel has `role="tabpanel"` and expects the parent to own matching `id`/`aria-labelledby` tab controls (`panel-<section>` and `tab-<section>`).
- The route may return `queryLog`, while the UI label is "Query Log". Preserve the response key names when changing the API contract.
- External detection uses the shared client-safe `isExternalTeamMemberRecord` from `src/utils/project-access.ts` (explicit `member_kind`, vendor `account_type`, `vendor_id`, vendor name snapshot, or `is_external_team_member`); this labels the responsible-person picker only and does not grant project access. See ADR-0042.

## Related context

- Parent page: [src/app/projects/[id]/page.jsx](../../../../../src/app/projects/[id]/page.jsx).
- Shared HTTP helper: [src/utils/http.js](../../../../../src/utils/http.js).
- Project membership policy: [ADR-0034](../../../../adr/0034-project-membership-lead-policy-and-explicit-scopes.md) and ADR-0042.
- [Components root](../README.md).
