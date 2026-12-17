# Task 14: Run log, morning report and caps

## Goal

A log a person can read at 7 a.m., a full morning report, a night that stops on time and within budget and says why, and a night that rides out an outage instead of ending.

## Read first

`docs/SPEC.md` sections 5.5, 5.7, 9.1, 9.2, 9.3, 10 (all) and 12.3.

## Files

- `src/log/events.ts`: type `EventData` per event type from SPEC 10.2 (replace the loose `Record<string, unknown>`), so a wrong payload does not compile.
- `src/log/render.ts`: one line per event, `HH:MM:SS  <bug key or ->  <role and attempt>  <text>`, as in SPEC 10.1. `run.log` is written next to `events.jsonl` on every append. Agent events read by role ("Skeptic reviewer vetoed attempt 2").
- `src/log/redact.ts`: SPEC 10.4. Every write to `runs/` goes through it (event writer, report, questions, PR bodies, agent prose).
- Heartbeat: the driver appends `heartbeat` every 15 s while a night runs, with the current bug and step, from a timer that keeps running during waits and pauses (with `waiting` set).
- `src/night/health.ts` and the pause loop of SPEC 9.3: `TransientOutageError` → `night.paused`, health check every `outage.pauseMinutes`, `night.unpaused`, resume the same bug; unrecoverable errors → `night.stopped`, report, exit 5. Remove any "errored in a row" stop; run the health check after each `errored` bug.
- `src/workflows/report.ts`: all parts of SPEC 10.5, including disputed bugs. The Reporter agent's summary and question drafts are inserted as sanitised text; every number, state and link comes from `facts`. The template fallback covers every part the agent would write.
- `src/night/caps.ts`: `checkNightCaps(ledger, config, now)` and `checkCallCaps(ledger, bugKey, config, now)` returning `{ ok: true } | { ok: false, cap, detail, scope: "night" | "bug" }`. Pure. Covers Tirion calls, agent calls and the shared spend cap.
- The Tirion adapter increments `counters.tirionCalls` (and a per-bug count) **before** each call, and sets `TIRION_SESSION_COST_CAP_USD` from what the night has left (SPEC 9.1). The agent provider wrapper from task 07 gets `checkCallCaps` as its `checkCaps` function.
- Steps return `capped: true` as SPEC 5.2 describes; the driver marks remaining bugs `skipped_cap` on a night cap; `cap.hit` is logged once per cap. The hard stop at `maxHours + 15 min` aborts the current workflow through the same path as SIGINT (task 10) and goes to the report.

## Tests

- Redaction: each pattern in SPEC 10.4, and the literal value of a set env var named in `.env.example` (including `ANTHROPIC_API_KEY`).
- Render: a golden file for a recorded `events.jsonl` covering every event type (`test/fixtures/events/night.jsonl` → `night.run.log`).
- Report: a golden file from a recorded ledger and events covering every final state (including `disputed`), a resume, a cap hit, and both the agent summary and the template fallback. A Reporter answer that contains a number or a link does not change the rendered counts or add a link.
- `caps.ts` table-driven over every cap with an injected clock, including a deadline after midnight, and spend split between agents and Tirion.
- E2e with fake-tirion: `maxCallsPerNight: 2` and a two-bug backlog → the first bug proceeds until the cap, the second is `skipped_cap`, the report lists the cap. `agents.maxCallsPerNight: 0` → every agent step falls back and the night still finishes.
- A crash right after a counter increment and before the call does not let the night exceed the cap after restart.
- Tirion spend survives a kill: a call that was started and never settled counts at its own cost cap after a resume (a saved reservation, as `counters.agentReserved` does for model calls), so repeated kills cannot pass `spend.maxUsdPerNight`. Today only the number of calls is safe; the dollars of a killed call are lost.
- Heartbeat interval uses the injectable clock; no real 15 s waits in tests. Heartbeats keep coming while a provider wait is in progress.
- E2e outage that recovers: the stub provider answers 529 for longer than the call budget, then recovers. The night pauses (`night.paused`), the health check fails twice then passes (stubbed endpoints), the night unpauses, the bug is `published`, fake-tirion was not called again for finished steps, and `run.log` reads as a wait, not an error.
- E2e outage past the deadline: the night goes to the report at the deadline with the bug in its last state.
- E2e bad key: 401 on the first triage call → `night.stopped`, exit 5, no Tirion call made.
- Three 400s in a row on different calls → `night.stopped` with reason naming the model configuration.
- Spend: a logical call with two 529s and a 200 adds only the 200's usage; a refusal plus its retry adds both.
- Redaction does not eat ordinary text: a variable whose name looks secret but whose value is not (`SSH_KEY_PATH=/Users/me/.ssh/id`, `KEY_ROTATION=2026-12-17`, `KEYBOARD_LAYOUT=published`) must not blank out paths, dates or states, and the fixed parts our own code writes (the PR marker, states, bug keys, night ids, event types) are never redacted. The listed variables are always treated as secrets.

## Done when

`npm run check` passes and the thin-slice e2e test from task 09 also checks that `run.log` exists and has one line per event.
