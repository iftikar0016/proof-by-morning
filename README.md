# Proof by Morning

Overnight agents that take a bug backlog and leave behind fixes that are already proven.

> **Status: early.** This repository holds the design and the build plan. The project setup (build, lint, typecheck, tests, CI) is in place; the product code is still being written, task by task.

## What it will do

You point it at a small TypeScript repository before bed. By morning:

1. **Triage** collects bugs from GitHub issues and SonarQube. Code ranks them and merges obvious duplicates; a Triage agent then judges less obvious duplicates and likely severity.
2. **Reproducer** has [Tirion](https://www.tirioncode.com) write a test that fails because of the bug.
3. **Fixer** has Tirion fix the bug, with SonarQube (Vortex) checking the change.
4. **Skeptic** accepts a fix only when the new test failed before the fix and passes after it, the rest of the suite still passes, and SonarQube is clean. These rules are code. When they pass, a reviewer agent reads the report, the test and the diff, and can veto a fix that misses the reported bug or only special-cases the test. It can never accept a fix the rules rejected. A rejected fix goes back with the reason, a capped number of times; a fix the reviewer keeps vetoing is listed as "disputed", with no pull request. If no usable review can be had, the fix is not published either.
5. **Reporter** opens draft pull requests (at most five a night, never merged) and writes a morning report. A Reporter agent writes the summary and, for a bug it could not reproduce, a question for the person who reported it, which is not posted. Every number, state and link in the report comes from code.

The agents will run on [Omega](https://github.com/future-agi/omega). The Triage, Skeptic reviewer and Reporter agents are model-backed Omega agents (Anthropic API) with no tools. The Reproducer and Fixer run Tirion as Omega-supervised subprocesses. A short outage of the model API pauses the night instead of ending it. Progress is saved after every step, so if the process is killed it resumes where it stopped, without redoing finished work or paying twice for a finished model call.

## Documents

- [`docs/SPEC.md`](docs/SPEC.md): architecture, state machine, proof rules, caps, security and test strategy.
- [`docs/tasks/`](docs/tasks/): the ordered build tasks.

## How it is built

- **Tirion** (Sonar's coding agent) is the main coding tool: it will write the product code from the tasks in `docs/tasks/`. At runtime, the agents will also call Tirion to write tests and fixes.
- **SonarQube Cloud** will check every change, both while the project is built and at runtime through Vortex.
- **Omega** (Future AGI) will run the agents and save their progress.
- **Anthropic API** will power the three Omega agents at runtime.

### Other AI tools used

- **Claude Code (Anthropic, Opus model)** is used for planning, the Omega feasibility spike, writing the specification and task prompts in `docs/`, and code review. It does not write the product code.

## How to run

`pbm` itself is not runnable yet. To run the project checks (lint, typecheck, tests with coverage thresholds), use Node 22.18 or later:

```
npm ci
npm run check
```

`npm run build` compiles to `dist/`. Run instructions for `pbm` will be added once the first end-to-end slice works.

## License

[MIT](LICENSE)
