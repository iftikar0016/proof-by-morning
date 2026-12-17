# Task 10: Pull the plug

## Goal

The hackathon's restart test, automated: kill the process mid-job, restart, and it resumes from the last saved step without repeating finished work, and without a Tirion still editing files from the first run.

## Read first

`docs/SPEC.md` sections 3.1, 3.6, 6.3, 6.5 (all steps, including signals) and 13 (the pull-the-plug paragraph).

## Files

- `src/night/driver.ts`: add SPEC 6.5 step 1 (lock, using `acquireLock` from task 03, with an `isOurProcess` that checks the command line), step 2 (`killOrphans` from task 05, logging `orphan.killed`) and `night.resumed` with `lastSeq`, `gapMs`, `previousPid`, `bugsDone`, `currentBug`. Record each process start and end in `ledger.processes`.
- SIGINT and SIGTERM handling: abort the running workflow's `signal`, log `night.interrupted`, release the lock, exit 130. The abort reaches tools as `context.signal` (SPEC 3.9 (c)); pass it to the Tirion adapter's `supervisor.start({ signal })`.
- `src/fakes/`: a fake-tirion script `hang-on-fix.json` (call 1 writes the test, call 2 hangs forever writing `heartbeat.log`, call 3 writes the fix).
- `scripts/pull-the-plug.sh`: a manual demo for the video: starts `pbm run --fake` on a scratch copy of the fixture, waits for `step.started` of `fix` in `events.jsonl`, `kill -9`s the pbm process by its pid, shows that no fake-tirion is left, restarts, and prints the resumed run log lines.

## Tests

- `test/e2e/pull-the-plug.e2e.test.ts` with `hang-on-fix.json`: spawn `pbm run --fake`; wait for fake-tirion call 2 (the calls file) and for `heartbeat.log` to grow; SIGKILL the pbm process. Then assert, before restarting:
  - within 3 s the fake-tirion pid from call 2 is dead and `heartbeat.log` stops growing;
  - the lock file still names the dead pid.
  Restart `pbm run --fake` and assert after it exits 0:
  - `events.jsonl` has `night.resumed` with `previousPid` = the killed pid, and `seq` is strictly increasing over the whole file;
  - fake-tirion was called exactly 3 times in total: the reproduce call was not repeated;
  - the bug is `published`, and the fake GitHub has exactly one PR for it;
  - `step.finished` for `reproduce` in the second process has `memo: true`, or `reproduce` did not start at all in the second process.
- Kill during `reproduce` instead: after restart, reproduce runs again from a fresh worktree and the end state is the same.
- Kill twice (during reproduce, then during fix): still one PR, still `published`.
- Kill while the Skeptic reviewer's stub model call hangs: after restart the bug is `published`, and fake-tirion was not called again.
- Kill during an outage wait inside the agent wrapper: after restart the wait starts again from zero (it is not stored), and the bug finishes once the stub recovers.
- A second `pbm run` while the first is alive exits 3.
- SIGINT during `fix`: exit 130, `night.interrupted` logged, lock released, no fake-tirion left; restart finishes the night.
- The log and the ledger agree after every kill. The ledger is written before the event, so a kill in between loses the event, and the driver skips a bug that is already final: killed right after the PR was recorded, a night ends `published` with no `bug.state` to `published` and no `pr.opened`. On resume, every move the ledger holds and the log does not is appended once, marked `recovered: true`. Test it by stopping exactly between the two writes, for each final state.

## Done when

`npm run check` passes, the kill tests pass five runs in a row locally (say so in the session; CI runs them once), and `scripts/pull-the-plug.sh` works on macOS.
