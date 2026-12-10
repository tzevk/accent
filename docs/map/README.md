# Repository map

**Scope:** tracked repository files, organized by their repository-root paths.

Use this map to find responsibilities, architectural boundaries, and non-obvious constraints before opening implementation files.
The map describes current code. Linked rules and decision records retain their authority.

## Find context for a file

1. Match the repository path below.
2. Follow mirrored folders to the nearest guide.
3. Read named file notes and linked decisions before changing that area.

For `src/app/api/payroll/runs/route.js`, start at [API handlers](src/app/api/README.md), then follow payroll.
For an unnamed file, its nearest folder guide supplies context; read the file for its exact behavior.
Root files are covered by [root configuration and document ownership](configuration.md).
Map documents themselves belong to the [documentation boundary](docs/README.md); the mirror stops there.

## Repository paths

| Repository path          | Context                                                                        |
| ------------------------ | ------------------------------------------------------------------------------ |
| `src/`                   | [Application layers and cross-layer navigation](src/README.md)                 |
| `src/app/`               | [Pages, shell, and HTTP handlers](src/app/README.md)                           |
| `src/components/`        | [Shared and feature UI](src/components/README.md)                              |
| `src/lib/`               | [Domain rules and shared helpers](src/lib/README.md)                           |
| `src/server/`            | [Server commands and queries](src/server/README.md)                            |
| `src/utils/`             | [Infrastructure and legacy domain helpers](src/utils/README.md)                |
| `e2e/`                   | [Browser journeys, fixtures, and independent database evidence](e2e/README.md) |
| `scripts/`               | [Harnesses, migration orchestration, and operational tools](scripts/README.md) |
| `drizzle/`               | [Historical callbacks and native migrations](drizzle/README.md)                |
| `seeds/`                 | [Development data](seeds/README.md)                                            |
| `public/`                | [Static artwork and document templates](public/README.md)                      |
| `docs/`                  | [Documentation owners and status boundaries](docs/README.md)                   |
| `.github/`               | [CI workflows and verification boundaries](.github/README.md)                  |
| `.husky/`                | [Commit and push hooks](.husky/README.md)                                      |
| `.claude/skills/verify/` | [Verification procedure](.claude/skills/verify/README.md)                      |
| `.impeccable/`           | [Design metadata and historical surface contracts](.impeccable/README.md)      |

## Read the right authority

- [Coding standards](../../CODING_STANDARDS.md) own implementation, security, data, and verification requirements.
- [Domain glossary](../../GLOSSARY.md) owns business vocabulary.
- [Decision records](../adr/) own accepted decisions and their stated tradeoffs.
- [Documentation index](../README.md) distinguishes operator guides, explanations, plans, and historical audits.
- [Verification map](../agents/verification-map.md) locates existing proof; it does not record a passing run.

Source evidence can differ from older prose. Guides flag known differences instead of silently treating plans as implemented behavior.
An observed workaround without a recorded reason is an observation, not a new architectural decision.

## Keep the map current

Follow [architecture map maintenance](../../CODING_STANDARDS.md#architecture-map) when paths, responsibilities, decisions, or workarounds change.
A guide is a navigation aid, not permission to skip the source or the task's required checks.
Local credentials, dependencies, build output, databases, and ignored scratch files are outside this map.
Tracked historical files remain accounted for, with their status distinguished from current entry points.
