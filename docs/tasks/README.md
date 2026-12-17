# Build tasks

Prompts for Tirion, in order. Each one is sized for one Tirion session and names the spec sections it implements, the files it touches and the checks that show it is done. Run them in `/build` mode from the repository root.

Submissions close **Wed Dec 23, 23:59 IST**. Each task has a target date (end of that day) and a mark: **must** tasks are the cut line for submitting; **should** tasks are dropped first if time runs out.

| # | Task | Reaches | Target | Mark |
|---|---|---|---|---|
| 01 | [Project setup](01-project-setup.md) | `npm run check` green on an empty project; CI with SonarQube Cloud | Dec 17 | must |
| 02 | [Real Tirion headless check](02-tirion-headless-check.md) | flags, results and isolation checked on the real CLI; part B once a key exists | Dec 17 (A), Dec 18 (B) | must |
| 03 | [State primitives and config](03-state-and-config.md) | atomic JSON, ledger, step memo, lock, event log, `pbm.config.json` | Dec 17 | must |
| 04 | [Fixtures and git adapter](04-fixtures-and-git.md) | fixture target repo, fake Tirion, worktrees and patches | Dec 18 | must |
| 05 | [Tirion adapter and guard](05-tirion-adapter-and-guard.md) | Omega `SubagentSupervisor`, `pbm-guard`, orphan kill | Dec 18 | must |
| 06 | [Proof rules](06-proof-rules.md) | local test box, Vitest JSON, tamper checks, P0 to P4 | Dec 18 | must |
| 07 | [Omega agents](07-omega-agents.md) | Triage, Skeptic reviewer and Reporter agents; schemas; metering and memo provider; stub model | Dec 18 | must |
| 08 | [Bug workflow](08-bug-workflow.md) | the Omega per-bug graph with the reviewer agent, checkpoints and step memos | Dec 18 | must |
| 09 | [Night driver: thin slice](09-night-driver-thin-slice.md) | `pbm run --fake`: one bug through all five roles and three agents | Dec 18 | must |
| 10 | [Pull the plug](10-pull-the-plug.md) | SIGKILL mid-fix and mid-agent, resume, no repeated work, no orphans | Dec 18 | must |
| 11 | [Triage sources](11-triage-sources.md) | GitHub and SonarQube issues, dedupe and rank, Triage agent bounds | Dec 19 | must |
| 12 | [Real Tirion, real agents and SonarQube](12-real-tirion-agents-and-sonar.md) | real runs on real bugs, P5 through a scratch SonarQube project | Dec 19 | must |
| 13 | [Publish to GitHub](13-publish-to-github.md) | idempotent branch push and draft PR, cap of 5 | Dec 19 | must |
| 14 | [Run log, report and caps](14-run-log-report-and-caps.md) | `run.log`, heartbeat, redaction, full report, every cap | Dec 20 | must |
| 15 | [Sandbox hardening](15-sandbox-hardening.md) | Docker test box, isolated `TIRION_HOME`, injection tests | Dec 20 | must |
| 16 | [Overnight run](16-overnight-run.md) | rehearsal on the night of Dec 20, final six-hour run on the night of Dec 21 | Dec 21 | must |
| 17 | [City screen](17-city-screen.md) | the live night city | Dec 21, in parallel from Dec 19 | should |

Milestones: thin slice with pull-the-plug (tasks 01 to 10) by **Dec 18**; real Tirion on real bugs (11 to 13) by **Dec 19**; first full six-hour rehearsal on the **night of Dec 20**; final run by **Dec 21**.

Where a should-level cut is needed inside a must task, these parts go first: the local SonarQube fallback in task 12 (if the scratch project works), `pbm status --watch` in task 16, and the golden-file breadth in task 14 (keep one golden file per output).

The city screen (17) reads only `events.jsonl`, so it can be built from a recorded log while tasks 12 to 16 and the nights run.

## Rules for every task

- Read `docs/SPEC.md` sections named in the task before writing code. If the spec and the task disagree, the spec wins; if the spec is wrong, say so in the session and change the spec in the same commit.
- SonarQube Cloud checks every push (the Vortex link inside Tirion is no longer part of the hackathon). Fix every issue it raises in code you wrote.
- Tests come with the code, in the same task. `npm run check` (lint, typecheck, tests with coverage thresholds) must pass at the end. Never skip, delete or weaken a test or a threshold to get there.
- Do not add runtime dependencies beyond `@future-agi/omega-core` (pinned `1.4.2`) and `zod` without saying why in the session.
- Import Omega only from `@future-agi/omega-core`. Never install anything from the `@omega/*` npm scope: it belongs to someone else.
- Never read, print or commit secrets. `.env` stays untracked.
- Commit in small steps with plain messages (for example `Add ledger store`). No trailers of any kind in commit messages.
