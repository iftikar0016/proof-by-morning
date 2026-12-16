# Task 13: Caps

## Goal

The night stops on time and within budget, and says why.

## Read first

`docs/SPEC.md` sections 9.1, 9.2 and 10.2 (`cap.hit`).

## Files

- `src/night/caps.ts`: `checkNightCaps(ledger, config, now)` and `checkCallCaps(ledger, bugKey, config, now)` returning `{ ok: true } | { ok: false, cap, detail, scope: "night" | "bug" }`. Pure.
- The Tirion adapter increments `counters.tirionCalls` (and a per-bug call count in the ledger) **before** each call, through `LedgerStore.update`, and adds `costUsd` after it if present.
- Steps return `capped: true` as SPEC 5.2 describes; the driver marks remaining bugs `skipped_cap` on a night cap; `cap.hit` is logged once per cap.
- The hard stop at `maxHours + 15 min` aborts the current workflow through the same path as SIGINT (task 09) and goes to the report.

## Tests

- `caps.ts` table-driven over every cap with an injected clock, including a deadline that falls after midnight.
- E2e with fake-tirion: `maxCallsPerNight: 2` and a two-bug backlog → first bug proceeds until the cap, second is `skipped_cap`, report lists the cap.
- A crash right after the counter increment and before the call does not let the night exceed the cap after restart.

## Done when

`npm run check` passes.
