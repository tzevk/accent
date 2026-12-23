# docs/

**Scope:** the tracked documentation files under `docs/` and the rules that decide which document is authoritative.

This is the root of the documentation map. The repository mirror stops here: [docs/README.md](../../README.md) and the rest of this folder are described by the folder guides below, not by another nested map layer.

## What lives here

| Area                 | Purpose                                                                                                           | Guide                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Root index and audit | The published guide index and the dated security audit                                                            | this page                                           |
| `adr/`               | 39 accepted decision records, including amendments and unimplemented designs                                      | [adr/](adr/README.md)                               |
| `agents/`            | Contributor workflow: domain reading, issue tracker, local database, reliability checks, triage, verification map | [agents/](agents/README.md)                         |
| `app/`               | Product guides and feature contracts for Leads, Payroll, Projects, Reports, and Tickets                           | [app/](app/README.md)                               |
| `standards/`         | Coding, security, data, payroll, testing, and map-maintenance rules, one file per discipline                      | [CODING_STANDARDS.md](../../../CODING_STANDARDS.md) |
| `explanations/`      | System references, dated audits, change logs, and external research                                               | [explanations/](explanations/README.md)             |
| `todo/`              | Priority plans, open follow-ups, completed work, and superseded audits                                            | [todo/](todo/README.md)                             |

## Read the right authority

1. [docs/README.md](../../README.md) selects a guide by task. Its Repository map section points at the code map.
2. [CODING_STANDARDS.md](../../../CODING_STANDARDS.md) indexes the implementation, security, data, and verification rules in `docs/standards/`.
3. [GLOSSARY.md](../../../GLOSSARY.md) owns domain vocabulary.
4. [docs/adr/](../../adr/) owns accepted decisions and their tradeoffs.
5. The matching folder guide below owns navigation and status for its documents.
6. The named source file owns current behavior. A document's status line only describes what its author observed.

An audit records a past review. A plan records proposed work. A research note informs a decision. None of them proves current behavior.

## Status vocabulary

The corpus uses prose status lines rather than one schema:

- **Current reference / operator guide** — intended to describe present behavior, with a stated verification date.
- **Implementation** — shipped behavior and named source files; a dated note can make part of it historical.
- **Design / specification** — an approved or proposed contract. Check whether it was implemented.
- **Research note** — evidence and options, explicitly not a decision.
- **Audit** — findings and severities from a date. Re-verify before calling an item open or fixed.
- **Plan / follow-up** — proposed work. A checked box still deserves a source check.
- **Historical / superseded** — retained for rationale or audit; do not apply as current instructions.
- **Not implemented** — an explicit warning that the described behavior does not exist yet.

## Root files

| File                                              | Current note                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [docs/README.md](../../README.md)                 | Published guide index and map entry point. It groups guides by task, lists ADRs by area, and separates audits and plans.                                                                                                                                                                                                                     |
| [docs/SECURITY_AUDIT.md](../../SECURITY_AUDIT.md) | Dated 2026-08-06, re-verified 2026-09-28, with later findings SEC-26–SEC-33. The 2026-09-28 status corrections override the original table where they differ. The remediation plan reports all seven workstreams implemented; production credential rotation, MySQL firewall/TLS, and the legacy rich-text scrub stayed with the repo owner. |

Local notes, scratch records, and reference assets are outside the published canonical docs and outside this map.

## Current-versus-historical traps

- [ADR-0038](../../adr/0038-timesheets-use-recorded-work-periods.md) is accepted and implemented in current source (`work_periods`, `src/app/api/work-periods/route.ts`, Playwright coverage); see also [activity-daily-entries](../../explanations/activity-daily-entries.md).
- The payroll operator guide was refreshed 2026-12-13 for #503; its pre-#503 CTC-hours section is labelled historical. Production deployment remains unverified.

- Statements that the Playwright harness was removed describe 2026-10-10. A minimal harness was restored and is live.
- Many documents cite `migrations/*.js`; active migrations now live under `drizzle/`. Treat the old paths as historical provenance, not current locations.
- The Lead Audit design and implementation describe a five-view dashboard. The current page is one Lead outcomes list; the older server operations survive.
- Older verification records cite `e2e/artifacts/` and removed specs. They describe a run at that revision, not current coverage.

## How an agent finds canonical context

1. Match the repository path to [the repository map](../README.md).
2. Read the nearest mirrored folder guide for ownership and traps.
3. For behavior, read the current source file named by the guide.
4. For a rule, read the owning file listed in [CODING_STANDARDS.md](../../../CODING_STANDARDS.md).
5. For a term, use [GLOSSARY.md](../../../GLOSSARY.md); for an accepted choice, the ADR.
6. For existing proof, use [the verification map](../../agents/verification-map.md); do not claim a run.
7. For a task, follow [docs/README.md](../../README.md) and the [issue tracker](../../agents/issue-tracker.md).

## Maintenance

Follow [architecture map maintenance](../../standards/architecture-map.md). Put one operational rule in one guide and link it elsewhere. Keep audit evidence, research, and plans visibly separate from current instructions. Record a temporary route visibility or status exception beside the guide that owns it, with a date and change reference.
