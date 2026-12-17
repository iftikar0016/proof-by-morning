# Task 05: Tirion adapter and the guard

## Goal

Run a coding CLI through Omega's `SubagentSupervisor` the way the spike proved works, and make sure it can never outlive the orchestrator.

## Read first

`docs/SPEC.md` sections 3.5, 3.6, 3.11, 5.6, 6.5 (step 2) and 12.2, and what task 02 recorded.

## Files

- `sonar-project.properties`: add `bin` back to `sonar.sources` (task 03 follow-up set it to `src` because `bin/` did not exist yet), now that `bin/pbm-guard.mjs` exists.
- `bin/pbm-guard.mjs`: exactly as SPEC 5.6 describes (plain JS, no dependencies). Writes its pidfile from `PBM_GUARD_PIDFILE`, runs the command in its own process group, kills the group when its parent changes, forwards signals, exits with the child's code.
- `src/ports/tirion.ts`: `TirionPort`, `TirionRequest`, `TirionResult` from SPEC 4.2.
- `src/adapters/tirion-omega.ts`: `OmegaTirionAdapter` built on `SubagentSupervisor` (stable `supervisorId: "pbm-<nightId>"`), `FileSubagentSessionStore`, `LocalSandbox({ mode: "local", root: worktree, inheritEnv: false })` and `createShellSubagentProfile`. Status mapping and exit-75 retry as in SPEC 5.6 (make the retry waits injectable so tests do not sleep). The env allowlist from SPEC 12.2 (with `TIRION_HOME`, `HOME`, the cost-cap and telemetry variables) is built by an exported pure function `tirionEnv(processEnv, config, remainingUsd)`. The argv of SPEC 5.6 is built by an exported pure function `tirionArgs(...)`. The prompt goes on stdin (`--prompt -`); results are read from `--result-file` and `--output-last-message`, with exit codes 143 and 130 mapped as SPEC 5.6.
- `src/night/orphans.ts`: `killOrphans(guardsDir, { isGuard })`: for each pidfile, if the pid is alive and is a `pbm-guard` process, SIGTERM the group, wait up to 2 s, SIGKILL; remove the pidfile; return what it killed. Then `sweepStaleSessions` on a supervisor with the same stable id.

## Tests (integration, with fake-tirion from task 04)

- `tirionArgs` snapshot: contains `--prompt -`, `--in-process`, `--session-id` with the night, bug, role, attempt and try, and never the prompt text.
- Exit 0 → `ok`; exit 143 → `timed_out`; exit 1 → `failed`; exit 75 twice then 0 → `ok` after 3 tries with the waits of SPEC 5.6 (injected sleep), each try with a new `--session-id`, none counted against the call caps; exit 75 for longer than `outage.budgetMinutes` → `retryable` (the step turns that into `TransientOutageError`, SPEC 9.3); a deadline sooner than the budget cuts the waits short.
- A hang with a short timeout → `timed_out`, and fake-tirion's pid is dead afterwards.
- `tirionEnv` drops `GITHUB_TOKEN`, `SONAR_TOKEN` and `ANTHROPIC_API_KEY` and keeps only the allowlist; set a fake `GITHUB_TOKEN` in the test process and assert fake-tirion did not see it (fake-tirion should record its env keys in the calls file for this).
- Profile `env.HOME` overrides `HOME` in the child (SPEC 3.9 (d)); keep this as a regression test for Omega upgrades.
- **Parent death:** a helper script starts the adapter with a hanging fake-tirion and is SIGKILLed by the test; within 3 s fake-tirion is dead and `heartbeat.log` stops growing. A second case without the guard (call the CLI directly) shows the child survives, then the test kills it by pid: this documents why the guard exists.
- `killOrphans` kills a live guard group left by a killed parent and ignores a pidfile whose pid is not a guard.

## Done when

`npm run check` passes and no fake-tirion process is left running after the test suite (add an `afterAll` that asserts it).
