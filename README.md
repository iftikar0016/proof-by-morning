# Proof by Morning

Overnight agents that take a bug backlog and leave behind fixes that are already proven.

> **Status: early.** This repository holds the design and the build plan. The product code has not been written yet.

## What it will do

You point it at a small TypeScript repository before bed. By morning:

1. **Triage** collects bugs from GitHub issues and SonarQube, merges duplicates and ranks them.
2. **Reproducer** has [Tirion](https://www.tirioncode.com) write a test that fails because of the bug.
3. **Fixer** has Tirion fix the bug, with SonarQube (Vortex) checking the change.
4. **Skeptic** accepts a fix only when the new test failed before the fix and passes after it, the rest of the suite still passes, and SonarQube is clean. Otherwise it sends the bug back with the reason, a capped number of times.
5. **Reporter** opens draft pull requests (at most five a night, never merged) and writes a morning report. For a bug it could not reproduce, it drafts a question for the person who reported it, and does not post it.

The agents will run on [Omega](https://github.com/future-agi/omega). Progress is saved after every step, so if the process is killed it resumes where it stopped without redoing finished work.

## Documents

- [`docs/SPEC.md`](docs/SPEC.md): architecture, state machine, proof rules, caps, security and test strategy.
- [`docs/tasks/`](docs/tasks/): the ordered build tasks.

## How it is built

- **Tirion** (Sonar's coding agent) is the main coding tool: it will write the product code from the tasks in `docs/tasks/`. At runtime, the agents will also call Tirion to write tests and fixes.
- **SonarQube Cloud** will check every change, both while the project is built and at runtime through Vortex.
- **Omega** (Future AGI) will run the agents and save their progress.

### Other AI tools used

- **Claude Code (Anthropic, Opus model)** is used for planning, the Omega feasibility spike, writing the specification and task prompts in `docs/`, and code review. It does not write the product code.

## How to run

Not runnable yet. Setup and run instructions will be added once the first end-to-end slice works.

## License

[MIT](LICENSE)
