# Task 09: Night driver, the thin end-to-end slice

## Goal

`pbm run --fake` takes one hard-coded bug from the fixture repo through all five roles, with all three agents on the stub model, and writes a morning report. This is the first time the whole product runs.

## Read first

`docs/SPEC.md` sections 2, 5.3 to 5.5, 5.7, 6.5, 8 (`--fake`), 10.2 and 10.5.

## Files

- `src/workflows/triage.ts`: the `pbm-triage` workflow (SPEC 5.4) with tools `collect_github`, `collect_sonar`, `candidates`, the `triage_agent` agent step and `finalize`. In this task the sources are `FakeGitHub` and `FakeSonar` reading `test/fixtures/backlog/one-bug.json` (one GitHub issue describing the fixture's cart bug). `candidates` may rank by order (the real rules are task 11); `finalize` already validates the agent's answer and falls back as SPEC 5.4.
- `src/workflows/report.ts`: `pbm-report` with `facts`, the `reporter_agent` agent step and `render`, writing `runs/<nightId>/morning-report.md` with parts 1 and 2 of SPEC 10.5 (the rest is task 14); `render` falls back to the template when the agent's answer is invalid.
- `src/night/driver.ts`: `runNight(deps, options)` implementing SPEC 6.5 steps 1 to 7 except orphan killing and signal handling (task 10). Writes `night.started`, `triage.finished` (or `triage.fallback`), `agent.call`, `bug.state`, `step.started` / `step.finished` (mapped from Omega `onEvent`), `night.finished` to `events.jsonl`. P0 baseline runs at the start of phase `bugs` and is cached.
- `src/cli/pbm.ts` and `src/cli/args.ts`: `pbm run [--config <path>] [--fake] [--new]` and `pbm status` (prints the current night's phase and each bug's state from the ledger). Exit codes: 0 done, 3 already running, 4 config changed, 5 stopped by an unrecoverable failure (SPEC 9.3), 1 other errors.
- `src/fakes/index.ts`: builds all fake ports for `--fake`.
- `test/fixtures/backlog/one-bug.json` and a `pbm.config.json` for the e2e test, written into the temp dir by the test.

## Tests

- `test/e2e/thin-slice.e2e.test.ts`: copy the fixture repo into a temp git repo, write a config with `--fake` paths and fake-tirion script `repro-then-fix.json`, run the built CLI (`node dist/cli/pbm.js run --fake`) as a child process. Build once in a Vitest `globalSetup` (`test/e2e/global-setup.ts`) so the e2e tests always run the current code. Assert: exit 0; ledger phase `done`; the bug is `published`; the fake GitHub holds exactly one draft PR for `pbm/gh-1`; `morning-report.md` exists and names the bug; `events.jsonl` contains, in order, `night.started`, `triage.finished`, `bug.state` to `reproducing`, `reproduced`, `fixing`, `checking`, `accepted`, `published`, and `night.finished`, plus `agent.call` events for `triage-agent`, `skeptic-reviewer` and `reporter-agent`.
- The same run with `triage-garbage.json` as the agent script still publishes the bug and logs `triage.fallback`.
- With a reviewer script that refuses twice, the bug ends `unreviewed`, the fake GitHub has no PR, and the report lists it as proven but not reviewed.
- With the stub provider answering 401: the night stops with `night.stopped`, exit code 5, and a report saying the model key was refused.
- Running `pbm run --fake` again on the finished night does nothing and exits 0.
- `pbm status` prints the bug and its state.
- Infrastructure failures are bounded per bug: a bug whose step keeps failing for an infrastructure reason while the tool's health check passes ends `errored` after 3 failures in a row at the same step, with the reason, and the night goes on to the next bug. The count is in the ledger, so a restart does not reset it, and a step that finishes does.

## Done when

`npm run check` passes and the e2e test runs in under 60 seconds.
