# src/

**Scope:** application source, colocated tests, runtime entry points, and document templates.

Accent keeps pages, HTTP handlers, shared UI, domain workflows, and infrastructure in one source tree.
These folders describe existing ownership, not a fully enforced dependency hierarchy.

## Entry points

| Path                                          | Read for                                                                          |
| --------------------------------------------- | --------------------------------------------------------------------------------- |
| [app/](app/README.md)                         | Route pages, application shell, and HTTP handlers.                                |
| [components/](components/README.md)           | Shared UI and extracted feature workspaces.                                       |
| [lib/](lib/README.md)                         | Domain rules, shared types, browser helpers, and financial command/query modules. |
| [server/](server/README.md)                   | Server-side domain commands and queries, including partial database schemas.      |
| [utils/](utils/README.md)                     | Shared database/auth infrastructure and substantial legacy domain helpers.        |
| [hooks/](hooks/README.md)                     | Client data, permissions, activity, and presence hooks.                           |
| [context/](context/README.md)                 | Session context and client authentication state.                                  |
| [types/](types/README.md)                     | Shared declarations and third-party type augmentation.                            |
| [receipts/](receipts/README.md)               | Receipt document templates.                                                       |
| [proxy.ts and instrumentation.js](runtime.md) | Request admission, rate limits, and process startup work.                         |

## Trace a change across layers

Start with the owning page or handler, then follow its real imports.
A feature may span a large page, shared components, library helpers, and server commands.
Older handlers also contain direct SQL and calculations; folder names alone do not establish a clean service boundary.

- Browser data and forms: [client conventions](../../../CODING_STANDARDS.md#client-data-and-forms).
- Authentication and permission decisions: [security rules](../../../CODING_STANDARDS.md#authentication-and-security) and [utility context](utils/README.md).
- Database commands and schema changes: [data invariants](../../../CODING_STANDARDS.md#database-and-data-invariants).
- Domain meanings: [glossary](../../../GLOSSARY.md), not similarly named fields in a different feature.

## Existing proof

Tests remain beside implementation under this tree.
Their presence identifies intended contracts, not a recorded passing run.
[Verification context](../e2e/README.md) and the [verification map](../../agents/verification-map.md) connect cross-layer outcomes.
Follow [testing and verification](../../../CODING_STANDARDS.md#testing-and-verification) to choose the required proof.
