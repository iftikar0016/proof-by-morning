# Task 02: State primitives

## Goal

The small, well-tested building blocks every crash-safe part depends on.

## Read first

`docs/SPEC.md` sections 6.1, 6.3, 6.5 (step 1 only) and 10.2.

## Files

- `src/state/atomic.ts`: `atomicWriteJson(path, value)` (write `path.tmp-<pid>`, fsync, rename, fsync the directory; create parent directories) and `readJsonIfExists<T>(path, parse?)`.
- `src/state/ledger.ts`: `LedgerStore` with `load(nightId)`, `create(initial)`, `update(fn)` (read, apply a pure function, atomic write, return the new ledger). Types `Ledger`, `BugLedgerEntry`, `BugState`, `TERMINAL_STATES` exactly as in SPEC 4.1 (put shared types in `src/types.ts`). `setBugState(ledger, key, to, reason?)` must reject transitions not allowed by the state machine in SPEC 5.1 (encode the allowed transitions as a table).
- `src/state/memo.ts`: `readMemo(file, inputsHash)` returns the output only if the stored `inputsHash` matches; `writeMemo(file, inputsHash, output)`; `hashInputs(value)` (sha256 of canonical JSON with sorted keys).
- `src/state/lock.ts`: `acquireLock(path, isOurProcess)` with `O_EXCL`; returns `{ release }`, or throws `LockHeldError` when the pid in the file is alive and `isOurProcess(pid)` is true; takes over a stale lock and reports that it did.
- `src/log/events.ts`: `EventLog` with `open(file)` (reads the file, drops a trailing partial line, finds the last `seq`) and `append(type, data, extra?)` writing one `PbmEvent` line (SPEC 10.2 envelope; `data` typed loosely for now as `Record<string, unknown>`). `readEvents(file)` skips lines that do not parse.

## Tests

- Atomic write: a reader never sees partial content (write a large value, read concurrently in a loop); a leftover `.tmp-*` file is ignored.
- Ledger: every allowed and every forbidden transition, table-driven.
- Memo: hit, miss on changed inputs, miss on missing file.
- Lock: acquire, held by a live process (use the test's own pid), stale (a pid that does not exist).
- Event log: `seq` continues across two `open` calls; a file whose last line was cut mid-JSON is repaired on open and the next `seq` follows the last complete line.

## Done when

`npm run check` passes with the coverage thresholds, and every function above is exported from its module with the names given.
