# Task 08: The per-bug Omega workflow

## Goal

The `pbm-bug` workflow from SPEC 5.2, run and resumed through one runner factory, with each step idempotent through its memo, and the Skeptic reviewer agent inside it. Roles call the ports; in this task the Reproducer and Fixer use the Tirion adapter with fake-tirion, the reviewer uses the stub model from task 07, and publish uses a fake GitHub.

## Read first

`docs/SPEC.md` sections 3.1 to 3.4, 3.10, 5.1 to 5.3, 5.7, 6.1 to 6.4 and 11.

## Files

- `src/workflows/runner.ts`: `createRunner(...)` and `runOrResume(...)` exactly as SPEC 6.2: `durability: "sync"`, `journal: false`, `agents: [reviewerAgent(...).spec]` (the `.spec`, SPEC 3.10), the runtime's provider registry holding the `MeteredMemoProvider` from task 07, `onCheckpoint` saving only when `ctx.workflowId` matches, atomic writes, one `FileTraceSink` per bug. Catch a resume that fails because the graph changed: delete the checkpoint, return a flag so the caller logs `bug.restarted`, and run from the start.
- `src/workflows/bug.ts`: `bugWorkflow(maxFixAttempts)` builds the graph with `defineWorkflow`, `inputStep`, `toolStep`, `agentStep`, `outputStep` and `workflowEdge` from `@future-agi/omega-core`, nodes and edges exactly as SPEC 5.2, including the fallback edges and the conditional `review` agent step. `bugTools(deps)` returns the `ToolRegistry` with tools `reproduce`, `fix`, `skeptic`, `verdict`, `publish`, `question`, `dispute`, `unreviewed`, `giveup` (`unreviewed` is a node of SPEC 5.2 that this list used to leave out), each with `annotations: { idempotent: true }` and input `{ nightId, bugKey }`.
- `src/roles/reproducer.ts`, `src/roles/fixer.ts`: the step bodies of SPEC 6.3 (memo check, fresh worktree, Tirion call, patch, tamper check, P1 for the reproducer). Attempt numbers derived from memo files on disk (SPEC 6.3).
- `src/roles/prompts/reproducer.md`, `src/roles/prompts/fixer.md`: SPEC 11, with a version line. `src/roles/prompts.ts` builds the final prompt with the framing from `src/roles/framing.ts` (task 07); the fixer prompt carries earlier rule results as trusted text and any reviewer veto reason inside the untrusted frame; test that a report containing the delimiter line cannot close the block.
- `src/roles/reporter.ts`: for now, `publish` records the PR through a `FakeGitHub` (`src/fakes/github.ts`, file-backed JSON) using the idempotency rules of SPEC 6.4 rows "Draft PR" and "PR count"; `question`, `dispute` and `giveup` set their state (question drafts are written in phase 3).
- Tools update the bug's ledger state at the start and end of each step (SPEC 5.3), through `LedgerStore.update`.

## Tests

- Graph paths with stub tools and the stub model (no Tirion): not reproduced → `question`; accepted on pass 2 → `publish`; rules pass but the reviewer vetoes `maxVetoes` times → `dispute`, with no PR; rules fail → the reviewer is not called (count stub calls); a review that stays unusable (refusal twice, cut off twice, garbage twice) → `unreviewed`, no PR, patches on disk, and the reviewer stub called exactly twice; a refusal then a good answer → `publish`; never accepted with `maxFixAttempts: 3` → `giveup` after exactly 3 fix passes; `capped: true` from `fix` → `giveup` without another pass (the `any` loop condition, SPEC 3.9 (b); keep it as a regression test).
- An outage during the review longer than the budget fails the workflow with `TransientOutageError`; resuming after the stub recovers finishes the bug without calling fake-tirion again.
- Every step returns its memo without calling Tirion when the memo exists (count fake-tirion calls).
- Crash in the agent step: run in a child process with a stub that hangs on the review, SIGKILL it, resume in a new process: the bug finishes and the review stub was called again only because the first call never finished; then resume once more from the pre-review checkpoint and assert a memo hit with no new call.
- In-process resume: run with a tool that throws on the first `fix`, keep the failed checkpoint, resume, assert `reproduce` was not called again.
- The saver ignores a checkpoint whose `workflowId` differs.
- With fake-tirion and `repro-then-fix.json` on the fixture repo: the bug ends `published` in the fake GitHub, with `test.patch` and `fix-a1.patch` on disk; with `fix-needs-two.json` it ends `published` after attempt 2, and the fixer prompt of attempt 2 contains the verdict reason of attempt 1.

## Done when

`npm run check` passes.
