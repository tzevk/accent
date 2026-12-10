# .impeccable/

**Scope:** tracked design sidecar data and navigation surface contracts.

This folder records design tooling context. It is not application runtime configuration.

## Entry points

| File                                                                            | Context                                                           |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [design.json](../../../.impeccable/design.json)                                 | Token metadata, specimen markup, and a recorded design narrative. |
| [Navbar contract](../../../.impeccable/surfaces/src-components-navbar-jsx.md)   | Original top-bar direction and related source targets.            |
| [Sidebar contract](../../../.impeccable/surfaces/src-components-sidebar-jsx.md) | Original persistent navigation direction and source targets.      |

## Historical differences

The sidecar describes a light-only shell and a legacy gradient navbar.
The Navbar contract describes an inert dark-mode control.
[DESIGN.md](../../../DESIGN.md) now describes working theme switching and a flat navigation bar.
Its sidebar behavior also includes hover reveal absent from the older contract.

Treat these differences as recorded design history, not instructions to restore the old interface.
Read [current shell context](../src/app/shell.md) and the affected source before changing navigation.
The map records this mismatch without rewriting the original contracts.
