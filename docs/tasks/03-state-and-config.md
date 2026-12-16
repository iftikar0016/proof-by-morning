# Task 03: State primitives and config

## Goal

The small, well-tested building blocks every crash-safe part depends on, and the validated `pbm.config.json`.

## Read first

`docs/SPEC.md` sections 4.1, 5.1, 6.1, 6.3, 6.5 (step 1 only), 8, 9.1 and 10.2.

## Files

- `src/state/atomic.ts`: `atomicWriteJson(path, value)` (write `path.tmp-<pid>`, fsync, rename, fsync the directory; create parent directories) and `readJsonIfExists<T>(path, parse?)`.
- `src/state/ledger.ts`: `LedgerStore` with `load(nightId)`, `create(initial)`, `update(fn)` (read, apply a pure function, atomic write, return the new ledger). Types `Ledger`, `BugLedgerEntry`, `BugState`, `TERMINAL_STATES` exactly as in SPEC 4.1, including `disputed`, `vetoes`, `reviewerNote` and the counters (put shared types in `src/types.ts`). `setBugState(ledger, key, to, reason?)` must reject transitions not allowed by the state machine in SPEC 5.1 (encode the allowed transitions as a table).
- `src/state/memo.ts`: `readMemo(file, inputsHash)` returns the output only if the stored `inputsHash` matches; `writeMemo(file, inputsHash, output)`; `hashInputs(value)` (sha256 of canonical JSON with sorted keys).
- `src/state/lock.ts`: `acquireLock(path, isOurProcess)` with `O_EXCL`; returns `{ release }`, or throws `LockHeldError` when the pid in the file is alive and `isOurProcess(pid)` is true; takes over a stale lock and reports that it did.
- `src/log/events.ts`: `EventLog` with `open(file)` (reads the file, drops a trailing partial line, finds the last `seq`) and `append(type, data, extra?)` writing one `PbmEvent` line (SPEC 10.2 envelope; `data` typed loosely for now as `Record<string, unknown>`). `readEvents(file)` skips lines that do not parse.
- `src/config/schema.ts`: a zod schema matching the example in SPEC 8 (including `agents` and the new `tirion` keys), with `.strict()` objects (unknown keys are errors), defaults where the spec shows them, and limits: `maxFixAttempts` 1 to 10, `maxDraftPrs` 1 to 5, `maxBugs` 1 to 50, `agents.reviewer.maxVetoes` 1 to 5, `deadline` as `HH:MM`, positive integers for minutes, hours and calls, positive numbers for prices and USD caps.
- `src/config/load.ts`: `loadConfig(path)` returns `{ config, hash }`. `hash` is sha256 of the canonical JSON (sorted keys, defaults applied). Paths in the config are resolved relative to the config file's directory. Errors list every problem with its JSON path.
- `pbm.config.example.json` at the repo root: a complete, valid example for the fixture target (`test/fixtures/target-ts` arrives in task 04; refer to it by path).

## Tests

- Atomic write: a reader never sees partial content (write a large value, read concurrently in a loop); a leftover `.tmp-*` file is ignored.
- Ledger: every allowed and every forbidden transition, table-driven, including `checking → disputed` and `checking → rejected` after a veto.
- Memo: hit, miss on changed inputs, miss on missing file.
- Lock: acquire, held by a live process (use the test's own pid), stale (a pid that does not exist).
- Event log: `seq` continues across two `open` calls; a file whose last line was cut mid-JSON is repaired on open and the next `seq` follows the last complete line.
- Config: the example validates; each limit rejects an out-of-range value with a message naming the field; an unknown key is rejected; two files differing only in key order and whitespace hash the same, and changing one value changes the hash.

## Done when

`npm run check` passes with the coverage thresholds, and every function above is exported from its module with the names given.
