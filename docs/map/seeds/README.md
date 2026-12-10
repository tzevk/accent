# seeds/

**Scope:** development-only fixture data for roles, users, employees, companies, projects, leads, and proposals.

The seeds are not migrations. They never run automatically, are never imported by `drizzle/`, and must not touch staging or production.

## Entry points

| Path                                                                  | Responsibility                                                                                                                 |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| [01_dev_dummy_data.js](../../../seeds/01_dev_dummy_data.js)           | Roles, two users, two employees, three companies, five deliverable categories, and five projects with tab JSON.                |
| [02_dev_leads_proposals.js](../../../seeds/02_dev_leads_proposals.js) | Seven leads and six proposals. Requires companies from seed 01 or an existing development database.                            |
| [scripts/seed.ts](../../../scripts/seed.ts)                           | Refuses non-development environments, non-loopback hosts, and unsafe database names. Runs both seeds in separate transactions. |
| [scripts/seed-queries.ts](../../../scripts/seed-queries.ts)           | Explicit reads plus one bound insert helper for the eight seeded tables.                                                       |
| [scripts/migration-target.ts](../../../scripts/migration-target.ts)   | Resolves `DEV_DB_*`/`DB_HOST`/`DB_PORT`; the same target resolver as migrations.                                               |

`package.json` exposes `npm run seed` and `npm run seed:dev`. Both run [scripts/seed.ts](../../../scripts/seed.ts).

## What seed 01 creates

- Three `roles_master` rows: `super_admin`, `project_manager`, `employee`. Their permission arrays match the baseline documented in [20260825140000_restore_role_permissions_and_grant_leaves.ts](../../../drizzle/history/20260825140000_restore_role_permissions_and_grant_leaves.ts).
- Users `admin` and `rahul.sharma` with bcrypt cost 10, `is_super_admin` 0/1, and employee links. Credentials are development fixtures, not reusable secrets.
- Companies, deliverable categories, and five projects. Project JSON covers team, activities, schedule, documents, handover, manhours, queries, assumptions, lessons, meetings, input documents, and software.
- Manhours use `rate_employee` and `rate_client`, the current keys established by [20260821120000_rename_manhours_rate_keys.ts](../../../drizzle/history/20260821120000_rename_manhours_rate_keys.ts).

## What seed 02 creates

- Seven leads with company names, contacts, enquiry stage, source, and dates. Lead IDs use the current month and year.
- Six proposals with scope items, amounts, and some lead links. Proposal IDs use `PROP-<year>-<month>-00N`.
- It looks up companies and leads by name from the database. Missing companies become `company_id: null`; missing leads leave `lead_id` null.

## Safety and transaction boundaries

- `NODE_ENV` must resolve to `development`.
- The host must be `127.0.0.1`, `::1`, or `localhost`.
- The database name must not match `prod`, `stag`, or `crmaccent`, and must not equal a configured `STAGING_DB_NAME` or `PROD_DB_NAME`.
- Each seed file runs inside its own transaction. A failure rolls back that file, and the command exits non-zero.
- `insertSeedRows` escapes identifiers and binds values. It does not interpolate row data into SQL.
- The runner loads `.env` via `dotenv/config`, but the loopback and name guards still apply. Prefer shell-supplied variables, as [local database operations](../../../docs/agents/local-database.md) requires.

## Workarounds and traps

- **Count-based idempotence, not upsert.** Seed 01 skips roles/users when any user exists, and skips projects when any active project exists. A partially seeded database stays partial. Seed 02 skips all leads or all proposals when the count is non-zero.
- **Seed 02 is downstream of seed 01.** It needs companies. Run the full command; running file 02 alone against an empty database inserts leads with null companies.
- **`catch(() => 1)` hides missing tables.** Seed 02 treats a failed count as "data exists" and skips. Run migrations first; a missing `leads`/`proposals` table produces silence, not a schema error.
- **Fallback IDs can be wrong.** If users exist but no super admin is found, seed 01 uses user ID 1 and null employee IDs for project team JSON. Review the seeded project before relying on it.
- **Lead stages are not the canonical vocabulary.** Seed 02 writes values such as `Under Discussion`, `Awarded`, `Awaiting`, `Regretted`, `Close`, and `Converted to Proposal`. The lead migrations define `New`, `Attempting Contact`, `Connected`, `Qualified`, `Nurture`, `Disqualified`, and `Converted`, and preserve other labels as legacy review cases. Because migrations run before seeds, these fixture rows are not normalized. See [ADR-0031](../../../docs/adr/0031-legacy-lead-review-and-canonical-proposal.md).
- **Lead owners are names, not references.** Seed 02 fills `assigned_to` but not `owner_user_id` or `lead_ownership_history`. Current lead queues read the stable reference; fixture ownership needs the current app path.
- **Proposal data is fixture-only.** It does not exercise quotation drafts or revisions from the native proposal-quotation migration. Do not treat it as coverage for those tables.
- **No test or harness owns these files.** The E2E harness uses its own [fixture hooks](../../../e2e/fixtures/hooks.ts), not `seeds/`. There is no automated proof that the seeds still match the schema.

## Related context

- [Drizzle catalog](../drizzle/README.md)
- [Historical callbacks](../drizzle/history/README.md)
- [Database standards](../../../CODING_STANDARDS.md#database-and-data-invariants)
- [Local database operations](../../../docs/agents/local-database.md)
