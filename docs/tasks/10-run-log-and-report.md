# Task 10: Run log and morning report

## Goal

A log a person can read at 7 a.m., and a full morning report.

## Read first

`docs/SPEC.md` sections 10 (all) and 12.3.

## Files

- `src/log/events.ts`: type `EventData` per event type from SPEC 10.2 (replace the loose `Record<string, unknown>`), so a wrong payload does not compile.
- `src/log/render.ts`: one line per event, `HH:MM:SS  <bug key or ->  <role and attempt>  <text>`, as in SPEC 10.1. `run.log` is written next to `events.jsonl` on every append.
- `src/log/redact.ts`: SPEC 10.4. Every write to `runs/` goes through it (event writer, report, questions, PR bodies).
- Heartbeat: the driver appends `heartbeat` every 15 s while a night runs, with the current bug and step.
- `src/workflows/report.ts`: all seven parts of SPEC 10.5.
- `src/roles/reporter.ts`: question drafts with what was tried, the reproducer's last reason, and two or three specific questions built from a template (not from issue text).

## Tests

- Redaction: each pattern in SPEC 10.4, and the literal value of a set env var named in `.env.example`.
- Render: a golden file for a recorded `events.jsonl` covering every event type (`test/fixtures/events/night.jsonl` → `night.run.log`).
- Report: a golden file from a recorded ledger and events covering every final state, a resume, and a cap hit.
- Heartbeat interval uses the injectable clock; no real 15 s waits in tests.

## Done when

`npm run check` passes and the thin-slice e2e test from task 08 also checks that `run.log` exists and has one line per event.
