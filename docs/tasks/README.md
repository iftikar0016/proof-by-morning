# Build tasks

Prompts for Tirion, in order. Each one is sized for one Tirion session and names the spec sections it implements, the files it touches and the checks that show it is done. Run them in `/build` mode with Vortex connected, from the repository root.

| # | Task | Reaches |
|---|---|---|
| 01 | [Project setup](01-project-setup.md) | `npm run check` green on an empty project; CI with SonarQube Cloud |
| 02 | [State primitives](02-state-primitives.md) | atomic JSON, ledger, step memo, lock, event log |
| 03 | [Config](03-config.md) | `pbm.config.json` schema, loader, hash |
| 04 | [Fixtures and git adapter](04-fixtures-and-git.md) | fixture target repo, fake Tirion, worktrees and patches |
| 05 | [Tirion adapter and guard](05-tirion-adapter-and-guard.md) | Omega `SubagentSupervisor`, `pbm-guard`, orphan kill |
| 06 | [Proof rules](06-proof-rules.md) | local test box, Vitest JSON, tamper checks, P0 to P4 |
| 07 | [Bug workflow](07-bug-workflow.md) | the Omega per-bug graph with checkpoints and step memos |
| 08 | [Night driver: thin slice](08-night-driver-thin-slice.md) | `pbm run --fake`: one bug through all five roles |
| 09 | [Pull the plug](09-pull-the-plug.md) | SIGKILL mid-fix, resume, no repeated work, no orphans |
| 10 | [Run log and morning report](10-run-log-and-report.md) | `run.log`, heartbeat, redaction, full report |
| 11 | [Triage sources](11-triage-sources.md) | GitHub and SonarQube issues, dedupe and rank |
| 12 | [Publish to GitHub](12-publish-to-github.md) | idempotent branch push and draft PR, cap of 5 |
| 13 | [Caps](13-caps.md) | deadline, call caps, spend, per-bug time |
| 14 | [Sandbox hardening](14-sandbox-hardening.md) | Docker test box, Tirion `HOME`, PR text sanitising |
| 15 | [Real Tirion and the SonarQube check](15-real-tirion-and-sonar-check.md) | headless contract verified, P5 |
| 16 | [Overnight run](16-overnight-run.md) | setup command, scheduling, six-hour run, README run guide |
| 17 | [City screen](17-city-screen.md) | the live night city |

Tasks 01 to 09 reach the thin end-to-end slice: one hard-coded bug through all five roles with fake agents, surviving a SIGKILL.

## Rules for every task

- Read `docs/SPEC.md` sections named in the task before writing code. If the spec and the task disagree, the spec wins; if the spec is wrong, say so in the session and change the spec in the same commit.
- Keep Vortex on. Fix every issue it raises in code you wrote.
- Tests come with the code, in the same task. `npm run check` (lint, typecheck, tests with coverage thresholds) must pass at the end. Never skip, delete or weaken a test or a threshold to get there.
- Do not add runtime dependencies beyond `@future-agi/omega-core` (pinned `1.4.2`) and `zod` without saying why in the session.
- Import Omega only from `@future-agi/omega-core`. Never install anything from the `@omega/*` npm scope: it belongs to someone else.
- Never read, print or commit secrets. `.env` stays untracked.
- Commit in small steps with plain messages (for example `Add ledger store`). No trailers of any kind in commit messages.
