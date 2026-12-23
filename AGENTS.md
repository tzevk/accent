# Accent CRM — Agent Guide

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Communicating with the user

Use simplified technical English: one idea per sentence, active voice, plain words, and sentences under 20 words. Define technical terms once.

Ask only when blocked on a safe or correct choice. Otherwise proceed with a stated assumption. Report changes and material uncertainty.

## Task references

- **Inspect, change, or delegate repository files:** read the [repository map](docs/map/README.md) and nearest mirrored folder guide first. A small edit to a file the task names needs no map read. Follow [map maintenance](docs/standards/architecture-map.md) in the same change.
- **Use or name a domain concept:** search [GLOSSARY.md](GLOSSARY.md) for the term and read its entry, not the whole file. To change a term or ADR, follow [the domain documentation workflow](docs/agents/domain.md).
- **Implement, fix, refactor, or delegate code:** read [new files and implementation](CODING_STANDARDS.md#new-files-and-implementation) and the [development loop](docs/standards/verification.md#development-loop).
- **Format values, style UI, fetch client data, or build forms:** read [frontend](docs/standards/frontend.md).
- **Change API handlers, authorization, the route-auth lint rule, sessions, rate limits, or uploads:** follow [authentication and security](docs/standards/security.md).
- **Change queries, migrations, schemas, pools, or database-backed behavior, or use the Drizzle skill or MCP:** follow [database and data invariants](docs/standards/database.md) over any generic Drizzle example. Use Drizzle for new queries and `npm run migrate:make` for custom SQL. Leave existing SQL queries alone unless the task calls for changing them. Never use Kit or MCP to push, pull, rewrite, or apply migrations against this partial schema.
- **Change billing, salary, payroll, timesheets, or employee costs:** read [money and payroll](docs/standards/payroll.md).
- **Review a diff, choose checks, or verify a change:** follow the [`verify` procedure](.claude/skills/verify/SKILL.md) and [testing and verification](docs/standards/verification.md).
- **Add or change tests:** read [test design](docs/standards/test-design.md).
- **Push, or change hooks, CI, or build/deployment automation:** read [gates and CI](docs/standards/gates.md).
- **Verify a browser journey or change the CI `e2e` job:** follow [CI-owned browser verification](docs/standards/browser-tests.md).
- **Run local MariaDB, integration tests, or browser tests:** read [local database operations](docs/agents/local-database.md).
- **Work on GitHub issues:** follow [the issue tracker workflow](docs/agents/issue-tracker.md).
- **Triage labels:** follow [the triage-label workflow](docs/agents/triage-labels.md).
