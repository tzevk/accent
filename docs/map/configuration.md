# Root files

**Scope:** repository-root configuration, manifests, and project documents.

Root files connect application runtime, tooling, deployment, and documentation. Their consumers often live in different folders.

## Entry points

| Files                                                                                                                  | Responsibility and related context                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| [package.json](../../package.json), [package-lock.json](../../package-lock.json), [.node-version](../../.node-version) | Commands, dependency intent, resolved dependency graph, and the shared Node version. Read these for current versions and commands. |
| [next.config.ts](../../next.config.ts)                                                                                 | Runtime headers, redirects, upload buffering, server package boundaries, and PDF deployment tracing.                               |
| [tsconfig.json](../../tsconfig.json)                                                                                   | Mixed JavaScript/TypeScript input, the `@/*` source alias, generated route types, and test exclusions.                             |
| [postcss.config.mjs](../../postcss.config.mjs), [components.json](../../components.json)                               | Stylesheet processing and component-generator aliases. Generated UI targets the existing shared source folders.                    |
| [oxlint.config.ts](../../oxlint.config.ts), [.oxfmtrc.json](../../.oxfmtrc.json)                                       | Active lint and formatting configuration. The route-auth rule loads its method allowlist from scripts.                             |
| [vitest.config.ts](../../vitest.config.ts), [vitest.setup.ts](../../vitest.setup.ts)                                   | Maintained test inclusion, source aliases, explicit mock behavior, and conditional DOM setup.                                      |
| [vitest.confirm.config.ts](../../vitest.confirm.config.ts)                                                             | Separate local security-finding confirmation inputs under ignored `piolium/`; not the maintained unit suite.                       |
| [playwright.config.ts](../../playwright.config.ts)                                                                     | Browser configuration requiring the owned harness's base URL; [harness context](scripts/e2e/README.md).                            |
| [drizzle.config.ts](../../drizzle.config.ts)                                                                           | Migration-generation configuration; [migration context](drizzle/README.md).                                                        |
| [vercel.json](../../vercel.json), [.vercelignore](../../.vercelignore)                                                 | Ticket-email cron declaration and deployment exclusions. Operational tooling is not deployed with the app.                         |
| [.gitattributes](../../.gitattributes), [.gitignore](../../.gitignore)                                                 | Migration byte stability and local/generated/private file boundaries.                                                              |
| [.env.example](../../.env.example)                                                                                     | Variable names grouped by consumer, with example or optional settings. It is not operational configuration.                        |
| [opencode.json](../../opencode.json), [.mcp.json](../../.mcp.json)                                                     | Agent tool connections, including database tooling. Tool availability does not authorize an operational write.                     |

`PAYROLL_FRAPPE_START_MONTH` is an optional, server-only rollout setting. Leave
it unset until the first open Payroll Run and its database target are verified.
See the [payroll operator guide](../app/payroll/operator-guide.md#frappe-calculation-rollout).

## Runtime workarounds

The reasons below are recorded directly in [next.config.ts](../../next.config.ts).

- PDF tracing includes Chromium's compressed runtime assets for four named routes. JavaScript imports alone miss those files.
- Proxy buffering accommodates the base64 upload envelope. The upload handler still owns its image-size rejection.
- Development disk caching is disabled after stale styles appeared beside newer client code. Production caching remains enabled.
- The development badge is disabled because it covered the collapsed sidebar account menu.
- Permanent redirects retain retired payroll, employee-list, and Company Monthly Cost links.
- The old report API redirect preserves nested command paths. Read it before renaming report routes again.
- Global security headers and upload attachment headers share the same configuration. Their security rationale belongs to [ADR-0012](../adr/0012-rich-text-trust-boundary.md).

Follow [authentication and security](../../CODING_STANDARDS.md#authentication-and-security) when changing these boundaries.

## Verification boundaries

[vitest.config.ts](../../vitest.config.ts) includes colocated source tests and selected harness/tooling suites.
Its default environment is Node. DOM suites rely on their environment selection and conditional shared setup.
[vitest.setup.ts](../../vitest.setup.ts) binds storage to the actual jsdom window and loads DOM matchers only there.
A CPU-aware limit caps concurrent test files at four. Test isolation and file parallelism stay enabled.

[tsconfig.json](../../tsconfig.json) excludes test files. A production type check is not proof that test types were checked.
The browser configuration delegates database and app lifecycle to [scripts/e2e](scripts/e2e/README.md), not a config-owned server.
[CI context](.github/README.md) explains orchestration; [coding standards](../../CODING_STANDARDS.md#testing-and-verification) own check selection.

## Document ownership

| Document                                         | Read it for                                                                                          |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| [AGENTS.md](../../AGENTS.md)                     | Task-triggered context pointers and communication rules.                                             |
| [CODING_STANDARDS.md](../../CODING_STANDARDS.md) | Engineering requirements and map maintenance.                                                        |
| [README.md](../../README.md)                     | Product orientation and supported development entry points.                                          |
| [PRODUCT.md](../../PRODUCT.md)                   | Product scope, audiences, and principles; check detailed feature rules against their current owners. |
| [GLOSSARY.md](../../GLOSSARY.md)                 | Domain meanings; database column names are not interchangeable business terms.                       |
| [DESIGN.md](../../DESIGN.md)                     | Shared visual language; compare shipped behavior with [shell context](src/app/shell.md).             |

The dependency lockfile is generated resolution data, not an architectural decision log.
Read the manifests when dependency details matter rather than copying their versions into map guides.
