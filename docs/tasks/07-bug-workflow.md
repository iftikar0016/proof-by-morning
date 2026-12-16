# Task 07: The per-bug Omega workflow

## Goal

The `pbm-bug` workflow from SPEC 5.2, run and resumed through one runner factory, with each step idempotent through its memo. Roles call the ports; in this task the Reproducer and Fixer use the Tirion adapter with fake-tirion, and publish uses a fake GitHub.

## Read first

`docs/SPEC.md` sections 3.1 to 3.4, 5.1 to 5.3, 6.1 to 6.4 and 11.

## Files

- `src/workflows/runner.ts`: `createRunner(...)` and `runOrResume(...)` exactly as SPEC 6.2: `durability: "sync"`, `journal: false`, `onCheckpoint` saving only when `ctx.workflowId` matches, atomic writes, one `FileTraceSink` per bug. Catch a resume that fails because the graph changed: delete the checkpoint, return a flag so the caller logs `bug.restarted`, and run from the start.
- `src/workflows/bug.ts`: `bugWorkflow(maxFixAttempts)` builds the graph with `defineWorkflow`, `inputStep`, `toolStep`, `outputStep` and `workflowEdge` from `@future-agi/omega-core`, edges exactly as SPEC 5.2, including the fallback edges. `bugTools(deps)` returns the `ToolRegistry` with tools `reproduce`, `fix`, `skeptic`, `publish`, `question`, `giveup`, each with `annotations: { idempotent: true }` and input `{ nightId, bugKey }`.
- `src/roles/reproducer.ts`, `src/roles/fixer.ts`: the step bodies of SPEC 6.3 (memo check, fresh worktree, Tirion call, patch, tamper check, P1 for the reproducer). Attempt numbers derived from memo files on disk (SPEC 6.3).
- `src/roles/prompts/reproducer.md`, `src/roles/prompts/fixer.md`: SPEC 11, with a version line. `src/roles/prompts.ts` builds the final prompt with the untrusted-data framing; test that a report containing the delimiter line cannot close the block.
- `src/roles/reporter.ts`: for now, `publish` records the PR through a `FakeGitHub` (`src/fakes/github.ts`, file-backed JSON) using the idempotency rules of SPEC 6.4 rows "Draft PR" and "PR count"; `question` writes the draft file; `giveup` returns its state.
- Tools update the bug's ledger state at the start and end of each step (SPEC 5.3), through `LedgerStore.update`.

## Tests

- Graph paths with stub tools (no Tirion): not reproduced → `question`; accepted on pass 2 → `publish`; never accepted with `maxFixAttempts: 3` → `giveup` after exactly 3 fix passes; `capped: true` from `fix` → `giveup` without another pass (this checks the `any` loop condition SPEC 5.2 marks unverified; if Omega does not support it, change the graph and the spec, and say so).
- Every step returns its memo without calling Tirion when the memo exists (count fake-tirion calls).
- In-process resume: run with a tool that throws on the first `fix`, keep the failed checkpoint, resume, assert `reproduce` was not called again.
- The saver ignores a checkpoint whose `workflowId` differs.
- With fake-tirion and `repro-then-fix.json` on the fixture repo: the bug ends `published` in the fake GitHub, with `test.patch` and `fix-a1.patch` on disk; with `fix-needs-two.json` it ends `published` after attempt 2, and the fixer prompt of attempt 2 contains the verdict reason of attempt 1.

## Done when

`npm run check` passes.
