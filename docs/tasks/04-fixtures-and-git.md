# Task 04: Fixtures and the git adapter

## Goal

A tiny target repository to run against, a scriptable fake Tirion, and the git adapter that makes worktrees and patches.

## Read first

`docs/SPEC.md` sections 4.2 (`GitPort`, `PatchRef`), 6.3, 6.4 (commit row) and 13 (fake-tirion paragraph).

## Files

- `test/fixtures/target-ts/`: a small TypeScript library with Vitest (its own `package.json`, `vitest.config.ts`, `src/`, `test/`). It has a passing suite and two known bugs that no current test catches:
  1. `src/cart.ts` `total(items)` ignores `quantity` for discounted items.
  2. `src/dates.ts` `addDays(date, n)` is wrong across a month end.
  Add `BUGS.md` in the fixture describing both bugs the way an issue would.
  The fixture is **data**: it is not part of `src` coverage, and its source is excluded from duplication checks by `sonar.cpd.exclusions` (task 01).
- `test/fixtures/fake-tirion/fake-tirion.mjs`: plain Node script. Reads `FAKE_TIRION_SCRIPT` (path to a JSON file: an array of call behaviours) and `FAKE_TIRION_CALLS` (path of a JSONL file it appends one line to per call: pid, argv, cwd, time). The N-th call uses the N-th behaviour: `{ "writeFiles": { "<relative path>": "<content>" }, "exit": 0, "hangMs": 0, "stdout": { ... } }`. `hangMs: -1` hangs forever while appending to `heartbeat.log` in its cwd every 200 ms. It reads its cwd from `--cd` if given. It reads the prompt from stdin when called with `--prompt -` and records it in the calls file. It writes a `result-json` file to `--result-file` and the answer text to `--output-last-message` when those flags are given, shaped like the real ones in SPEC 3.11 (or `test/fixtures/tirion/result-ok.json` if task 02 part B produced it); a behaviour may override them.
- `test/fixtures/fake-tirion/scripts/`: ready-made scripts for the fixture's cart bug: `repro-then-fix.json` (call 1 writes a failing test for the cart bug, call 2 writes the fix), `fix-needs-two.json` (the first fix is wrong, the second right), `cannot-reproduce.json`.
- `src/ports/git.ts`: `GitPort` as in SPEC 4.2.
- `src/adapters/git-cli.ts`: implementation using `git` through `execFile` (never a shell). `freshWorktree` removes any worktree at the path (`git worktree remove --force`, then deletes the directory) and adds a detached worktree at `baseSha`. `diffToPatch` includes untracked files (`git add -A` into a temporary index, or `--intent-to-add`), writes `git diff --binary` output, returns sha256 and the file list. `commit` sets `GIT_AUTHOR_DATE` and `GIT_COMMITTER_DATE` and a fixed author. `pushBranch` and `remoteBranchSha` take the remote name from a constructor option; credentials are not this task.
- `test/helpers/temp-repo.ts`: creates a temp git repo from a fixture folder with one commit, returns its path and sha.

## Tests (integration, on temp repos)

- `freshWorktree` twice at the same path gives a clean tree even if files were left in it.
- Patch round trip: change, add and delete files, `diffToPatch`, apply to a fresh worktree, trees are identical.
- `commit` with the same inputs and date gives the same sha twice.
- fake-tirion: a script with two behaviours produces two lines in the calls file and the files it was told to write; `exit: 75` exits 75.

## Done when

`npm run check` passes; `cd test/fixtures/target-ts && npm install && npx vitest run` passes on the unchanged fixture (document this in the fixture's `BUGS.md`).
