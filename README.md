# Proof by Morning

Overnight agents that take a bug backlog and leave behind fixes that are already proven.

> **Status: in progress.** The whole night runs end to end, and survives being killed, with stand-ins for GitHub, SonarQube, the AI models and Tirion. Connecting the real services comes next (tasks 11 to 13).

## What it will do

You point it at a small TypeScript repository before bed. By morning:

1. **Triage** collects bugs from GitHub issues and SonarQube. Code ranks them and merges obvious duplicates; a Triage agent then judges less obvious duplicates and likely severity.
2. **Reproducer** has [Tirion](https://www.tirioncode.com) write a test that fails because of the bug.
3. **Fixer** has Tirion fix the bug, and SonarQube checks the change.
4. **Skeptic** accepts a fix only when the new test failed before the fix and passes after it, the rest of the suite still passes, and SonarQube is clean. These rules are code. When they pass, a reviewer agent reads the report, the test and the diff, and can veto a fix that misses the reported bug or only special-cases the test. It can never accept a fix the rules rejected. A rejected fix goes back with the reason, a capped number of times; a fix the reviewer keeps vetoing is listed as "disputed", with no pull request. If no usable review can be had, the fix is not published either.
5. **Reporter** opens draft pull requests (at most five a night, never merged) and writes a morning report. A Reporter agent writes the summary and, for a bug it could not reproduce, a question for the person who reported it, which is not posted. Every number, state and link in the report comes from code.

The agents will run on [Omega](https://github.com/future-agi/omega). The Triage, Skeptic reviewer and Reporter agents are model-backed Omega agents (Anthropic API) with no tools. The Reproducer and Fixer run Tirion as Omega-supervised subprocesses. A short outage of the model API pauses the night instead of ending it. Progress is saved after every step, so if the process is killed it resumes where it stopped, without redoing finished work or paying twice for a finished model call.

## Documents

- [`docs/SPEC.md`](docs/SPEC.md): architecture, state machine, proof rules, caps, security and test strategy.
- [`docs/tasks/`](docs/tasks/): the ordered build tasks.

## How it is built

- **Tirion** (Sonar's coding agent) is the main coding tool: it will write the product code from the tasks in `docs/tasks/`. At runtime, the agents will also call Tirion to write tests and fixes.
- **SonarQube Cloud** checks every push to this repository, and the quality gate on `main` has to pass. At runtime it will also check each fix before a pull request is opened.
- **Omega** (Future AGI) will run the agents and save their progress.
- **Anthropic API** will power the three Omega agents at runtime.

### Other AI tools used

- **Claude Code (Anthropic)** is used for planning, the Omega feasibility spike, writing the specification and task prompts in `docs/`, code review and attacking the result. It also made small corrections found in review, in tests, scripts and product code (for example in the Docker test box and the redaction of secrets); Tirion writes the product code.

## How to run

To run the project checks (lint, typecheck, tests with coverage thresholds), use Node 22.18 or later:

```
npm ci
npm run check
```

`npm run build` compiles to `dist/`. Then see the restart test for yourself:

```
npm run build
scripts/pull-the-plug.sh
```

It starts a night on a scratch copy of a small practice project, kills the program with `kill -9` in the middle of a fix, starts it again, prints the resumed log and checks the result. The program, the kill and the resume are real; the outside services are stand-ins, so it needs no keys and no network. A run against real services is refused until those parts are built.

## Configuration: SonarQube

`sources.sonar.enabled` turns SonarQube on (the backlog and rule P5). Set `sources.sonar.readIssues` to `false` to use SonarQube only as a check: no issues are read from `projectKey` and nothing asks about it, while P5 still runs on the scratch project (`<projectKey>-pbm-scratch`). `enabled: false` turns both off. With `readIssues: false` and GitHub off too the config is refused, because there is no source of bugs. See SPEC section 8.

## License

[MIT](LICENSE)
