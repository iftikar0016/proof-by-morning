# Proof by Morning: Specification

Version 0.1, 2026-12-17. This document is the source the product code is built from. Build tasks in `docs/tasks/` refer to its sections by number.

Words used with a fixed meaning:

- **Night**: one run over a backlog, from triage to morning report. Identified by a `nightId`.
- **Bug**: one triaged backlog item, possibly merging several duplicate reports. Identified by a `BugKey`.
- **Attempt**: one Fixer try at a bug. Attempts are numbered from 1.
- **Step**: one node of a bug's Omega workflow (reproduce, fix, skeptic, publish, question, giveup).
- **Proven**: the Skeptic accepted the fix under the rules in section 7.

Marks used throughout:

- **[verified]**: run against the published `@future-agi/omega-core` 1.4.2 package during the spike (section 3). The quoted lines are real output.
- **[unverified]**: read from type declarations or docs only, or not tried. Code that depends on it must be covered by a test that would fail if the claim is wrong.

---

## 1. Goals and non-goals

**Goals**

1. Take a backlog from GitHub issues and SonarQube issues of one small TypeScript repository and, unattended overnight, produce draft pull requests whose fixes are proven by a test that failed before and passes after.
2. Survive `kill -9` at any moment: on restart, resume from the last saved step, never redo a finished step, never leave a second copy of a side effect (branch, commit, PR).
3. Leave a readable run log and a morning report that a person can check in five minutes.
4. Run with fakes (no model key, no network) for tests and CI.

**Non-goals (v1)**

- Merging anything. PRs are drafts, and a person merges.
- Posting comments on issues. Questions are drafted to files only.
- Repositories that are not TypeScript/JavaScript, or that use a test runner other than Vitest. (Jest is a later adapter.)
- Several orchestrator processes at once. One process per state directory, enforced by a lock.
- Changing dependencies. A fix that edits `package.json` or a lockfile is rejected.

---

## 2. Architecture

```
pbm run ──▶ Night driver (one Node process, lock: .pbm/lock)
             │  ledger.json (night state, atomic writes)          events.jsonl (append-only run log)
             │
             ├─ Phase 1  Triage workflow (Omega)   GitHub issues + SonarQube issues → ranked, de-duplicated backlog
             │
             ├─ Phase 2  for each bug in rank order, while caps allow:
             │             Bug workflow (Omega AgentWorkflowRunner, checkpoint after every superstep)
             │
             │      in ─▶ reproduce ─(reproduced)─▶ fix ─▶ skeptic ─(accepted)─▶ publish ─▶ out
             │                │                      ▲         │
             │                │                      └─(loop: not accepted, at most N passes)
             │                └─(fallback)─▶ question ─▶ out   └─(fallback after N)─▶ giveup ─▶ out
             │
             │           reproduce, fix: Tirion headless via Omega SubagentSupervisor, wrapped by pbm-guard
             │           skeptic: deterministic proof rules; tests run in a sandbox (Docker, no network)
             │           publish: git push + GitHub draft PR, idempotent, at most 5 a night
             │
             └─ Phase 3  Report workflow (Omega)   morning-report.md, question drafts, final events

pbm city (separate process, later) ──▶ tails events.jsonl, draws the night city
```

**Roles.** Each of the five roles in the README is one module with one Omega node (or, for Triage and Reporter, one small workflow). The node label is the role name, so traces and the run log read by role.

| Role | Omega node(s) | Who does the work | Can change code? |
|---|---|---|---|
| Triage | `triage` workflow: `collect_github`, `collect_sonar`, `dedupe_rank` | deterministic code (optional LLM agent later, section 14) | no |
| Reproducer | `reproduce` | Tirion (`--mode build`) in a fresh worktree | test files only (enforced, 7.2) |
| Fixer | `fix` | Tirion with Vortex in a fresh worktree | source files only (enforced, 7.2) |
| Skeptic | `skeptic` | deterministic code; runs tests in the sandbox | no |
| Reporter | `publish`, `question`, `giveup` nodes + `report` workflow | deterministic code | no; pushes a branch it built from proven patches |

The Skeptic is code, not a model, on purpose: issue text is untrusted, and nothing in it can talk the gate into accepting.

**One workflow run per bug** (decision, section 3.3). The night driver is ordinary code that loops over the backlog; it is not itself an Omega workflow.

---

## 3. What the Omega spike proved

The spike ran in a scratch folder against `@future-agi/omega-core@1.4.2` and `@future-agi/omega@1.4.2` from npm (Node 26.15, macOS arm64). No model key was used. Steps were Omega `tool` steps calling stub tools that append to an `effects.jsonl` file, so re-runs could be counted. Each crash test spawned the workflow in a child process, sent it `SIGKILL` mid-step, and resumed in a **new** process from the checkpoint on disk.

### 3.1 Checkpoint and resume after SIGKILL [verified]

Graph: `in → triage → reproduce → fix ⇄ skeptic (loop, maxPasses 3) → report → out`. The skeptic stub rejects the first fix. The child was killed while `fix` pass 2 was running.

```
child pid 4567 killed: SIGKILL
saved checkpoint: phase=after_superstep superstep=4 completed=[in,triage,reproduce] next=[fix]
resume pid 4568: status=succeeded supersteps=9 stopReason=... "exit condition met at pass 2"
steps after checkpoint: fix(succeeded,pass 2 of 3) skeptic(succeeded,pass 2 of 3) report(succeeded) out(succeeded)
all effects: triage@4567 reproduce@4567 fix#1@4567 skeptic@4567 fix#2@4567 fix#3@4568 skeptic@4568 report@4568
```

What this shows:

- `triage` and `reproduce` did not run again after the resume.
- The step in flight at the kill (`fix`, pass 2) ran again: delivery is **at least once** for the interrupted step. Every step must be idempotent (section 6).
- The loop pass counter survives the crash: the resumed `fix` ran as pass 2 of 3, not pass 1.
- `AgentWorkflowRunner` takes an `onCheckpoint(checkpoint, { workflowId, workflowRunId, traceId })` option with `durability: "sync"`, which awaits each save before the next superstep. RESEARCH notes (from 1.0.x docs) said a saver had to listen to `onEvent`; in 1.4.2 `onCheckpoint` is the direct hook. The spike saved with write-to-`.tmp`-then-`rename`.
- Resume call: `runner.resume(workflow, { input: checkpoint.state.input }, { checkpoint })`. The resumed run gets a **new** `workflowRunId`; keep our own ids, not Omega's, as keys.
- Resuming from a checkpoint whose `phase` is `finished` returns the saved result and runs no tool (`resume from finished: status=succeeded toolCalls=0`). So a crash after a bug's workflow ended but before the ledger was updated is harmless.

### 3.2 Loops, branches and the exhausted-loop trap [verified]

The full per-bug graph shape from section 2 was run for three cases:

```
not reproduced:     status=succeeded calls=reproduce>question                                    out=succeeded
accepted on pass 2: status=succeeded calls=reproduce>fix>skeptic>fix>skeptic>publish             out=succeeded
never accepted:     status=succeeded calls=reproduce>fix>skeptic>fix>skeptic>fix>skeptic>giveup out=succeeded stop=loop "retry" hit 3 passes
```

- A loop is an edge with `loop: { until: <condition>, maxPasses }` from `skeptic` back to `fix`. Conditions test `output.content.<field>` of a `tool` step.
- **Trap:** without the `fallback` edge to `giveup`, an exhausted loop ends the run with `status: "succeeded"` and `output: null`. It does not fail. The bug graph must always have the fallback edge, and the driver must read the bug's outcome from our own step results, never from `status` alone.
- Three paths joining into one `out` node work; `out` runs once whichever path was taken.

### 3.3 A backlog of 12, killed at bug 7 [verified], and the design chosen

Three designs were each killed while bug 7's `fix` step was running and resumed in a new process:

```
[perbug]  after resume: RESUME bug 7 from [fix] fix:7 skeptic:7 reproduce:8 ... skeptic:12
[map]     after resume: RESUME phase=after_superstep next=[bugs] inFlight=[inFlightChildRuns] fix:7 skeptic:7 reproduce:8 ... skeptic:12
[durable] after resume: ORPHAN bug 7 status=running; RESUME bug 7 from [fix] fix:7 skeptic:7 reproduce:8 ... STORE succeeded:12
```

In all three, bugs 1 to 6 did not run again and bug 7 resumed at `fix` without re-running `reproduce`.

| Design | How it works | Verdict |
|---|---|---|
| **One workflow per bug + our ledger** | The driver loops over bugs. Each bug has its own checkpoint file. A JSON ledger records each bug's outcome. | **Chosen.** Simplest to test. Caps, the deadline and the global PR limit are checked between bugs in plain code. One bug's infrastructure failure does not stop the others. |
| One night workflow with a `map` step | `mapStep("bugs", bugWorkflow, { maxConcurrency: 1 })`. Omega saves the in-flight child (`inFlightChildRuns`). | Works, but the whole backlog is one superstep, so a clean stop (`drain`) cannot happen between bugs; a failing item stops the map ("once an item fails no new item starts", from the type docs); global caps would have to live inside the child. Also `onCheckpoint` is **inherited by child runners**: the first try overwrote the parent's checkpoint with a child's and the resume threw `references unknown workflow node: reproduce`. Filter on `context.workflowId`. |
| Durable run store as the ledger | `FileDurableRunStore`, `submitIfAbsent` per bug, `claimNext`, `complete`. | Works, but a durable run is an *agent* run: `complete()` needs a full `RunOutput` (the spike had to invent `toolResults`, `learningItems`, `memoriesWritten` or it threw `Cannot read properties of undefined (reading 'length')`), and its recovery "resumes after the latest saved tool turn, not at a graph step" (docs). We would be using it as a key-value store. |

Rule kept from the map attempt: **every `onCheckpoint` saver checks `context.workflowId` equals the top-level workflow id before writing.**

### 3.4 The Omega tool journal [verified]

With a `journal` (`FileOmegaDurableTaskJournalStore`) on the runner, the resume refused to re-run the interrupted step:

```
resume: status=failed ... "Durable tool step tool-node-... is started; its external effect is indeterminate, so Omega will not execute it again."
```

With the same journal and the tools annotated `annotations: { idempotent: true }`, the resume re-ran the step and succeeded. Without any journal, Omega prints the warning `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT ... tool calls re-run on resume` and re-runs the step.

**Decision:** do not use the Omega tool journal in v1. Our steps are idempotent by construction and keep their own step memo (section 6.3), which also lets a step know its attempt number. Pass `journal: false` to the runner [unverified that this silences the warning; harmless if not]. Revisit if judges value the journal (section 15).

### 3.5 Supervising an external CLI [verified]

A fake Tirion (`fake-tirion.mjs`) was run through `SubagentSupervisor` + `FileSubagentSessionStore` + `LocalSandbox({ mode: "local", root, inheritEnv: false })` + `createShellSubagentProfile({ command, args, env, timeoutMs })`.

```
exit 0:  session=succeeded exitCode=0
exit 1:  session=failed    exitCode=1
exit 75: session=failed    exitCode=75
   child saw: argv=["--prompt","fix bug 7",...] stdin="TASK ON STDIN: reproduce bug 7" secretVisible=false profileVar=demo-project
   envKeys=HOME,OMEGA_SUBAGENT_DEPTH,PATH,TEMP,TIRION_VORTEX_PROJECT,TMP,TMPDIR,_OMEGA_SBX_REAP_ID,__CF_USER_TEXT_ENCODING
timeout 1000ms (hang + grandchild): session=timed_out exitCode=1 timedOut=true
   after timeout: child alive=false, grandchild alive=false
cancel: session=cancelled exitCode=130 cancelled=true
trace kinds: agent.task.delegated, subagent.started, subagent.finished, agent.task.completed, agent.commitment.updated, subagent.failed, subagent.timed_out, subagent.cancelled
```

- **Task passing:** the `task` string is written to the child's **stdin**; `stdin: ""` on `start()` replaces it. `args` are passed as an argv array with no shell. We pass the prompt with `--prompt` in `args` and send an empty stdin, because Tirion's documented headless interface is `--prompt` [unverified that Tirion ignores stdin].
- **Exit codes:** Omega maps only 0 to `succeeded`; every other code is `failed`. Exit 75 (Tirion "provider connection lost, safe to retry") is **not** distinguished: our adapter reads `result.exitCode` itself. A timeout reports `exitCode: 1`, not 143; use `status === "timed_out"`.
- **Timeout and cancel** kill the whole process group (SIGTERM, then SIGKILL after 1.5 s), grandchildren included. The child is spawned `detached`, as its own process group leader (read in `sandbox.js`).
- **Env isolation:** with `inheritEnv: false` the child gets only `PATH`, `HOME`, temp-dir variables, Omega's own variables and the profile's `env`. A secret set in the parent (`PARENT_SECRET`) was not visible. **`HOME` is the real home directory**, so the child can read `~/.ssh`, `~/.config/gh` and the like. Section 12 addresses this.
- `cwd` is the sandbox root, reported as its real path (`/private/var/...` on macOS).

### 3.6 The parent is SIGKILLed while Tirion runs [verified]

```
=== without guard
parent 4756 SIGKILLed; fake tirion pid=4757, grandchild pid=4758
2s later: child alive=true grandchild alive=true heartbeat.log grew 210 bytes
store after restart: status=running supervisorPid=4756
sweepStaleSessions: swept 0
=== with guard
parent 4761 SIGKILLed; fake tirion pid=4763, grandchild pid=4764 (guard=true)
2s later: child alive=false grandchild alive=false heartbeat.log grew 0 bytes
=== with guard and a stable supervisorId
sweepStaleSessions: swept 1 -> failed
```

- **Without help, an orphaned Tirion keeps running and keeps writing files** after the orchestrator dies, because Omega spawns it detached. That would corrupt the restart test.
- `sweepStaleSessions()` only marks records `failed`; it does not kill processes. It sweeps only records whose `supervisorId` matches, so the supervisor needs a **stable** `supervisorId` (a fresh one swept 0).
- **Fix, proven:** run Tirion through a small guard (`pbm-guard`): it starts the real command in its own process group (the group Omega created) and polls `process.ppid` every 250 ms; when the parent changes (orphaned), it SIGTERMs the group, then SIGKILLs after 1.5 s. Section 5.6 specifies it, and section 6.5 adds a startup sweep as a second line of defence.

### 3.7 Logs and traces [verified]

- `onEvent` receives `workflow.started`, `workflow.superstep.started`, `workflow.step.started`, `workflow.step.finished`, `workflow.step.retrying`, `workflow.step.failed`, `workflow.checkpointed`, `workflow.finished`, `workflow.failed`, with `nodeId`, `superstep`, `attempt` and `loopPasses` (`[{ edgeId, pass, maxPasses }]`). `agentWorkflowStreamEventToJson(event)` gives a compact JSON form.
- `FileTraceSink(path)` on the runtime writes one JSON array of trace events (`workflow.*`, `tool.started`, `tool.finished`, `run.*`, `model.requested`, `model.responded`, ...). 28 events took 16 KB for a three-step run. It rewrites a JSON array, so use one trace file per bug, not one per night [size growth over six hours unverified].
- An `agentStep` with `model: "echo"` and `providers: new ProviderRegistry().register(new EchoModelProvider())` runs without a key: `output="Echo: Bug 7 ranked 1"`.

### 3.8 Where 1.4.2 differs from RESEARCH.md

| RESEARCH.md said | 1.4.2 (spike) |
|---|---|
| A saver must listen to `onEvent` for `workflow.checkpointed` | `onCheckpoint` + `durability: "sync" \| "async" \| "exit"` exist on `AgentWorkflowRunner` [verified]. `onEvent` still works. |
| Install `npm i -g @future-agi/omega` | Local install works; `node_modules/.bin/omega --version` prints `1.4.2`. Nothing global is needed. |
| Docs samples import `@omega/core` | The cookbook at tag v1.4.2 still imports `@omega/core`; rewrite to `@future-agi/omega-core`. All names used here resolve from `@future-agi/omega-core` [verified]. |
| `SubagentSupervisor` statuses `succeeded`, `failed`, `timed_out`, `cancelled` | Confirmed; exit 75 is just `failed` [verified]. |
| Not mentioned | Tool journal refuses to re-run an interrupted non-idempotent tool (3.4). Exhausted loops succeed with null output (3.2). `onCheckpoint` is inherited by child runners (3.3). Resume refuses a changed graph unless `allowGraphChange: true` [unverified, from types]. Default `maxSupersteps` is 64 and counts cumulatively across resumes [unverified, from types]. |
| `DurableRunController` / `DurableRunWorker` for durable runs | They queue **agent runs** (spec + model). Not used (3.3). |
| Not mentioned | `runOmegaDurableTaskEpoch` (journaled activity steps with idempotency keys and recovery plans) exists [unverified, docs only]. A candidate for the publish step later. |

Not tested in the spike: Tirion itself, SonarQube, a real model, Docker, the `signal`/`drain` cancellation options of a workflow run, `allowGraphChange`, the `any`/`all` loop conditions, Omega's OpenTelemetry or Future AGI cloud trace export, and runs longer than a minute.
