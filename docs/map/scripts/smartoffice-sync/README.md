# scripts/smartoffice-sync

**Scope:** the tracked SmartOffice biometric poller and its Windows task setup. This folder is deployed separately from the Next app.

The poller reads punches from an on-premises SQL Server, then POSTs them to the Accent attendance webhook. The CRM upserts into `attendance_logs`.

## Files

| File                                                                        | Responsibility                                                            |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [sync.mjs](../../../../scripts/smartoffice-sync/sync.mjs)                   | Port resolution, shard query, transform, batching, retry, state, logging. |
| [.env.example](../../../../scripts/smartoffice-sync/.env.example)           | Settings template.                                                        |
| [package.json](../../../../scripts/smartoffice-sync/package.json)           | Private ESM package; `mssql` only.                                        |
| [package-lock.json](../../../../scripts/smartoffice-sync/package-lock.json) | Locked dependency tree.                                                   |
| [task.xml](../../../../scripts/smartoffice-sync/task.xml)                   | Task Scheduler template with substitution tokens.                         |
| [setup-task.bat](../../../../scripts/smartoffice-sync/setup-task.bat)       | Fills the template, registers the task, runs one pass.                    |
| [README.md](../../../../scripts/smartoffice-sync/README.md)                 | Operator setup, settings, guarantees, troubleshooting.                    |

## Runtime behaviour

Each pass:

1. Resolves the SQLEXPRESS dynamic port through SQL Browser UDP 1434, unless `MSSQL_PORT` is pinned.
2. Reads punches whose `DownloadDate` (arrival at SmartOffice) is after the last position minus `LOOKBACK_MINUTES`.
3. Queries this month's and last month's `DeviceLogs_M_YYYY` shards. Missing shards are skipped.
4. Joins `Devices` and skips virtual devices with a blank or shared `12345678` serial.
5. Applies the optional `DEVICE_SERIALS` allowlist. It is normally empty: every office is stored, and the Attendance Report filters what it shows.
6. Sends batches to `WEBHOOK_URL` with `Authorization: Bearer WEBHOOK_SECRET`.

The CRM dedupes on `(employee_code, log_date, serial_number)`, so lookback overlap is safe. The poller also dedupes its own records by serial, date, and employee code before sending.

`--once` makes one pass. The default loop repeats every `POLL_SECONDS`. `--dry-run` fetches and prints sample records without POSTing. `--backfill-days=N` forces the window and ignores `state.json`. Unknown arguments exit 2 rather than silently starting loop mode.

## Time and direction

SmartOffice stores local wall time in a timezone-naive SQL `DATETIME`. Tedious hands it back as UTC-interpreted. `fmtLocal` therefore reads UTC getters to recover the wall clock. Local getters would add the host offset; `toISOString()` would shift it.

Only `AttDirection` is forwarded. It is blank on current devices, so the webhook stores NULL and the Attendance Report infers in/out from punch order. The sibling `Direction` column is never sent because these devices fill it with a constant `in`.

## State and batching

`state.json` stores `lastDownloadDate`, the newest arrival time seen, and an update time. Never track punch time (`LogDate`) instead: devices upload evening punches the next morning in several batches, newest first, and a punch-time position skips the later batches. A state file without `lastDownloadDate` is treated as a first run.

The position advances only after every batch was accepted. A failed POST leaves the old position, so the next pass retries the same window. The write uses a temporary file and rename.

Each POST has a 30-second timeout and up to three retries with 1, 5, and 15-second waits. Batch size defaults to 400. The log records the resolved instance, database, webhook, state, log, lookback, backfill, batch, and device filter.

`LOG_FILE` and `STATE_FILE` resolve against the script directory, not the working directory. A scheduled pass has no console, so `sync.log` is the only record.

## Windows task setup

Run `setup-task.bat` from the deployed folder. It finds `node.exe`, installs `mssql` if missing, requires `.env`, fills the XML, registers `SmartOffice Attendance Sync`, and runs one real pass.

The template disables battery gating, starts when available, ignores new instances, and limits a run to one hour. The task repeats every five minutes.

The default principal is LOCAL SYSTEM: SID `S-1-5-18` and no `<LogonType>` element. `schtasks` rejects `ServiceAccount`. `/user` uses `DOMAIN\User` and `InteractiveToken`, which only runs while that user is signed in.

Keep the XML declaration as `<?xml version="1.0"?>`. An explicit encoding attribute makes `schtasks /Create /XML` fail. The batch file drops unmatched principal lines and avoids XML comments.

`Last Result` meanings: `0` pass accepted, `1` pass failed, `2` bad argument, `267011` not run yet, `267009` still running, negative `2147024894` missing `node.exe`. `Power Management` must be empty.

## Dependency trap

`package.json` declares Node `>=18`, and the operator README says Node 18+. The lockfile includes transitive Azure packages that declare Node `>=22` (for example `@azure/identity` and `@azure/core-rest-pipeline`). Verify the deployed Node version satisfies the installed tree; do not assume the `>=18` claim is sufficient.

## Related context

- [SmartOffice operator guide](../../../../scripts/smartoffice-sync/README.md) owns deployment steps and troubleshooting.
- [Attendance webhook](../../../../src/app/api/attendance/webhook/route.ts) owns Bearer authentication and the upsert.
- [Attendance report](../../src/app/reports/attendance-report/README.md) owns in/out inference and the workplace filter.
- [ADR-0007](../../../adr/0007-device-punches-override-stored-times.md) owns punch precedence over authored status times.
- [ADR-0029](../../../adr/0029-attendance-report-in-out-first-last-punch.md) owns the first/last punch span.
