# src/app/api/admin/project-lead-policy/ and project-lead-access-review/

**Scope:** the shared Project Lead section policy and the read-only review of users whose project access comes only from projects they lead.

The policy is one document for every project, not a per-project setting ([ADR-0034](../../../../../../docs/adr/0034-project-membership-lead-policy-and-explicit-scopes.md)).
The access review writes nothing.

## Entry points

| File                                                                                                                     | Contract                                                                     |
| ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| [project-lead-policy/route.ts](../../../../../../src/app/api/admin/project-lead-policy/route.ts)                         | `GET`/`PUT` the shared section map.                                          |
| [project-lead-policy/route.test.ts](../../../../../../src/app/api/admin/project-lead-policy/route.test.ts)               | Permission, validation, normalization, and save/read tests with a mocked DB. |
| [project-lead-access-review/route.ts](../../../../../../src/app/api/admin/project-lead-access-review/route.ts)           | `GET` users whose only project relationship is `Project Lead`.               |
| [project-lead-access-review/route.test.ts](../../../../../../src/app/api/admin/project-lead-access-review/route.test.ts) | Session, permission, filtering, and super-admin tests.                       |

The page consumer is [admin/project-lead-policy/page.tsx](../../../../../../src/app/admin/project-lead-policy/page.tsx).

## Policy authorization

- Both methods first require `projects:update`.
- The handler then requires all-project scope: super admin, or `hasAllProjectScope(user)`.
- A `led` or `assigned` update grant is refused with `403`, even though it holds `projects:update`.
- The policy is shared, so a scoped editor must not rewrite what governs other projects.

## Policy behavior

- The row is `project_lead_policy` with `id = 1`; `PUT` is an upsert.
- `sections` must be an object. Each key must be a known work-section id; each value must be `hidden`, `view`, or `edit`.
- `normalizeLeadSectionRecord` fills omitted known sections with `edit` and drops unknown keys.
- The protected `commercial` pseudo-section is not a valid key; a request containing it is `400`.
- The response includes `updated_at` and `updated_by` from the stored row, or nulls when no row exists.
- Reads use the same `loadLeadPolicy` the project routes use, so a save is visible on the next request without a route cache.

## Access-review behavior

- `GET` requires a session and either super admin or `users:read`.
- It reads all non-deleted users, their role permissions, and every project's `project_team`.
- `selectLeadAccessReviewUsers` returns a user only when they hold `projects:update` and every project relationship is a lead relationship.
- The response carries user identity, role name, project count, and led-project count.
- The route does not change grants. An administrator narrows or removes them elsewhere.

## Workarounds and traps

- `canAdministerProjectPolicy` reads `is_super_admin` truthily, while other handlers compare `true`/`1`. Both work for the current user shape, but do not assume the same convention across routes.
- The policy route validates only `sections`; extra top-level fields are ignored.
- The test's fake `ensurePermission` reads `merged_permissions`, while the route's real gate uses the session user. The test proves the route's second gate, not the RBAC merge itself.
- The access-review test supplies `project_team` as JSON strings. Real rows may be arrays or malformed; the selector owns that parsing.
- The policy has no audit journal. The row keeps only the latest `updated_by` / `updated_at`.

## Existing proof

Both route tests run with mocked `withDb` and permission modules.
They pin `401`/`403`, the all-project scope refusal, section validation, normalization, upsert, and the read-only review filter.
They do not prove SQL against MariaDB or the real `projects.project_team` shape.

## Related context

- [Project rights library](../../../../../../src/lib/project-rights/index.ts) owns scopes, section ids, and normalization.
- [Project permissions design](../../../../../../docs/app/projects/permissions-design.md).
- [ADR-0034](../../../../../../docs/adr/0034-project-membership-lead-policy-and-explicit-scopes.md).
