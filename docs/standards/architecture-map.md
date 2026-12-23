# Architecture map

**Trigger: inspecting, changing, moving, or delegating repository files.**

The [repository map](../map/README.md) explains file ownership, architectural boundaries, and non-obvious constraints.
Its folders mirror repository-root paths; folder guides cover unnamed files beneath them.

1. Read the map entry point and nearest mirrored guide before investigating or editing a file. A small edit to a file the task names needs no map read; steps 3–6 still apply.
2. Follow its source references and canonical decisions. Give delegated work the relevant guide paths.
3. Update affected guides in the same change when responsibilities, boundaries, decisions, workarounds, or source paths change.
4. Add a mirrored folder guide when a new area needs distinct context; link it from its parent.
5. Remove obsolete notes and repair incoming links when files move or disappear.
6. Before finishing, check changed map links, anchors, formatting, and coverage of affected source paths.

Keep explanations concise and source-backed. Record an observed constraint without inventing its original rationale.
Link rules here, vocabulary in the glossary, and decisions in ADRs instead of creating competing copies.
Mark historical material and accepted-but-unimplemented decisions explicitly.
Ordinary edits need no map rewrite when its context remains accurate.
Map documents use the [documentation guide](../map/docs/README.md); the mirror does not repeat `docs/map/` recursively.
Keep credentials, private operational data, generated local output, and session work logs outside the map.
