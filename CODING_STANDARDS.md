# Coding standards

This index routes each task to its standard. Read only the files whose trigger matches.
Rules marked **[enforced]** are rejected by a tool; every other rule depends on the author and reviewer.

| Trigger                                                                   | Standard                                                      |
| ------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Adding or changing application code                                       | [New files and implementation](#new-files-and-implementation) |
| Inspecting, changing, moving, or delegating repository files              | [Architecture map](docs/standards/architecture-map.md)        |
| Formatting values, styling UI, fetching client data, or building forms    | [Frontend](docs/standards/frontend.md)                        |
| Changing sessions, API routes, authorization, rate limits, or uploads     | [Authentication and security](docs/standards/security.md)     |
| Changing queries, migrations, schemas, pools, or database-backed behavior | [Database and data invariants](docs/standards/database.md)    |
| Changing billing, salary, payroll, timesheets, or employee costs          | [Money and payroll](docs/standards/payroll.md)                |
| Implementing, reviewing, or verifying code                                | [Testing and verification](docs/standards/verification.md)    |
| Committing, pushing, or changing hooks, CI, or build automation           | [Gates and CI](docs/standards/gates.md)                       |
| Writing or changing tests                                                 | [Test design](docs/standards/test-design.md)                  |
| Writing, running, or debugging browser tests                              | [Owned browser runtime](docs/standards/browser-tests.md)      |

## New files and implementation

**Trigger: adding or changing application code.**

- Write every new code file in strict TypeScript. Follow `strict: true`, even though the repository also contains JavaScript.
- Read the relevant ADR before changing behavior governed by an accepted decision; search the [glossary](GLOSSARY.md) for domain terms.
