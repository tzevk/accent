# src/server/reports

**Scope:** server-side report implementations. This repository path currently contains one report folder, [lead-audit](lead-audit/README.md).

Report modules are read-only observers. They open their own database snapshot, share one observation clock, and never mutate application data. The Lead Audit report is the only implementation here; its guide covers the filter, section, evidence, and workbook files.

## Related context

- [Lead Audit guide](lead-audit/README.md)
- [Server layer guide](../README.md)
- [Lead domain guide](../leads/README.md)
- `src/app/api/reports/lead-audit/**` exposes the report reads.
