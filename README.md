# Proof by Morning

Overnight agents that take a bug backlog and leave behind fixes that are already proven. You point it at a small Vitest repository before bed; by morning there are draft pull requests, each with a test that failed before the fix and passes after it, and a report that says what was and was not proven.

## A night

```mermaid
flowchart LR
  A[GitHub issues<br/>SonarQube bugs] --> B[Triage<br/>rank, merge duplicates]
  B --> C[Reproducer<br/>Tirion writes a failing test]
  C --> D[Fixer<br/>Tirion fixes it]
  D --> E{Skeptic<br/>six checks P0 to P5}
  E -- rejected, with the reason --> D
  E -- proven --> F[Reporter<br/>draft pull request]
  F --> G[morning report]
```

1. **Triage** collects bugs from GitHub issues and SonarQube. Code ranks them and merges obvious duplicates; a Triage agent then judges less obvious duplicates and likely severity.
2. **Reproducer** has [Tirion](https://www.tirioncode.com) write a test that fails because of the bug.
3. **Fixer** has Tirion fix the bug, and SonarQube checks the change.
4. **Skeptic** accepts a fix only when the checks below pass. These rules are code. When they pass, a reviewer agent reads the report, the test and the diff, and can veto a fix that misses the reported bug or only special-cases the test. It can never accept a fix the rules rejected. A rejected fix goes back with the reason, a capped number of times; a fix the reviewer keeps vetoing is listed as "disputed", with no pull request. If no usable review can be had, the fix is not published either.
5. **Reporter** opens draft pull requests (at most five a night) and writes a morning report. A Reporter agent writes the summary and, for a bug it could not reproduce, a question for the person who reported it, which is written to a file and not posted. Every number, state and link in the report comes from code.

Progress is saved after every step, so if the process is killed it resumes where it stopped, without redoing finished work or paying twice for a finished model call. A short outage of the model API or another service pauses the night instead of ending it.

## Try it in two minutes without any key

You need Node 22.18 or later. No key, no Docker, no network is used.

```
npm ci
npm run build
scripts/pull-the-plug.sh
```

This starts a night on a scratch copy of a small practice project, kills the program with `kill -9` in the middle of a fix, starts it again, prints the resumed log and checks the result. The program, the kill and the resume are real; GitHub, SonarQube, the models and Tirion are stand-ins in this demo.

To see what the city screen can show, play a made-up night (its events were written by hand to show every state: 12 bugs, an outage, a kill and a resume, three draft PRs; it is not the log of a real run):

```
mkdir -p runs/demo
cp test/fixtures/events/city-demo.jsonl runs/demo/events.jsonl
node dist/cli/pbm.js city --config pbm.config.example.json --night demo --replay 10
```

Open the address it prints. The page says at the top that it is a replay of a made-up night.

## A real night

[`runs/2026-12-18/`](runs/2026-12-18/) is an unedited night on [cheerio](https://github.com/cheeriojs/cheerio)'s open issues, run unattended on a laptop with this repository at commit `b6cffee`.

- **Length:** 21:55 to 04:05 IST, 6 h 09 min.
- **Result:** 10 of 27 bugs proven fixed. 5 were opened as draft pull requests in a fork ([iftikar0016/cheerio](https://github.com/iftikar0016/cheerio/pulls)), 4 were held back by the cap of 5 per night, and 1 passed the checks but was disputed by the reviewer. 8 were given up and 9 got no failing test. Nothing was sent to cheerio itself.
- **Kill:** at 22:45 a timer script killed the program with `kill -9` ([`kill.log`](runs/2026-12-18/kill.log)). `scripts/night.sh` started it again and it resumed after 1 min 08 s without redoing the 22 finished bugs.
- **Cost:** $0.58, with Claude Haiku 5.5 for Tirion and the agents.
- **What it did not do:** the SonarQube check (P5) was off, because cheerio is not a project in our SonarQube organization. The second pass went over 17 bugs and proved none of them. From 23:04 the night was on watch and found no new reports.

Read [`morning-report.md`](runs/2026-12-18/morning-report.md) first, then [`run.log`](runs/2026-12-18/run.log). To watch the night as a city: `npm run build`, then `node dist/cli/pbm.js city --config pbm.config.example.json --night 2026-12-18 --replay 120`.

## Run it on your repository

The real services (GitHub, SonarQube Cloud, Docker, Tirion and the Anthropic API) are connected. [`docs/running.md`](docs/running.md) has every detail: the exact rights of each key, the images to pull, the exit codes, launchd and cron.

1. **Prepare.** Node 22.18+, Docker running, Tirion installed, a dedicated clone of the target (a Vitest project with a `package-lock.json`), the four keys (`ANTHROPIC_API_KEY`, `PBM_TIRION_PROVIDER_KEY`, `GITHUB_TOKEN`, and `SONAR_TOKEN` if SonarQube is on) in a file for `--env-file`, and `docker pull` of the two images.
2. **Configure.** Copy `pbm.config.example.json`, point `target` at your clone and repository, and, if SonarQube is on, create the scratch project `<projectKey>-pbm-scratch`. Run `pbm setup --config <path>`.
3. **Look.** `pbm triage --config <path>` prints what a night would work on; nothing is written and no model is called.
4. **Dry run.** With `publish.mode: "dry-run"`, run `scripts/night.sh --config <path> --env-file <path>`. It pushes and opens nothing. Read `runs/<night>/morning-report.md`.
5. **Draft pull requests.** Set `publish.mode` to `"draft-pr"` and run again, from `cron` or `launchd` if you like. Watch with `pbm status --watch` or `pbm city`.

Where things are: `runs/<night>/` holds `morning-report.md`, `run.log`, `events.jsonl`, `questions/` and `stdout.log`.

## How a fix is proven

A fix is accepted only when all six checks pass on the same attempt:

- **P0** The target's tests are green at the base commit, so a red test means something.
- **P1** The new test fails by assertion on the base commit with the fix absent, and fails again in a control run.
- **P2** With the fix, the new test passes.
- **P3** With the fix, the whole suite passes and no test that passed before is missing, skipped or failing.
- **P4** Neither the test nor the fix touches protected files (package files, lock files, Vitest and TypeScript config, CI) or tampers with the checks.
- **P5** SonarQube finds no new issue on the files the fix changes.

Tests run in a Docker container with no network. A check that cannot run counts as a failure, never a pass, and a broken tool (Docker, SonarQube) is not a verdict on the bug.

## What it never does

- It never merges a pull request, and its pull requests are drafts.
- It never force-pushes: a push is plain, and a branch that moved on the remote is refused.
- It never posts a question or a comment on an issue; questions are files.
- It never pushes outside `pbm/*`: the only branch it publishes for a bug is `pbm/<bug key>`.

## Known limits

- It works on Vitest projects that install with `npm ci` and have a `package-lock.json`. Other test runners and package managers are not supported.
- It is meant for small fixes: a bug that needs a large change, or that needs a service the test box does not have, ends as "gave up" or "not reproduced". A night takes at most 12 bugs by default and 5 draft pull requests.
- One night at a time per state folder; a second `pbm run` is refused while one is running.
- Tirion runs on your machine with network access; it is contained by its own sandbox, a separate home folder and an environment without your keys, not by a container. Use a target whose issues come from people you trust.
- The checks prove that a test went from red to green and that nothing else broke; they cannot prove that a fix is right or free of malice. That is why every pull request is a draft for a person to read.
- The SonarQube check needs a scratch project and takes minutes per fix.

## Documents

- [`docs/SPEC.md`](docs/SPEC.md): architecture, state machine, proof rules, caps, security and test strategy.
- [`docs/running.md`](docs/running.md): running and watching a night.
- [`docs/tasks/`](docs/tasks/): the ordered build tasks.

## How it is built

- **Tirion** (Sonar's coding agent) is the main coding tool: it wrote the product code from the tasks in `docs/tasks/`. At runtime, the agents also call Tirion to write tests and fixes.
- **SonarQube Cloud** checks every push to this repository, and the quality gate on `main` has to pass. At runtime it also checks each fix before a pull request is opened.
- **Omega** (Future AGI) runs the agents and saves their progress.
- **Anthropic API** powers the three Omega agents at runtime.

### Other AI tools used

- **Claude Code (Anthropic)** is used for planning, the Omega feasibility spike, writing the specification and task prompts in `docs/`, code review and attacking the result. It also made small corrections found in review, in tests, scripts and product code (for example in the Docker test box and the redaction of secrets); Tirion writes the product code.

## Developing

To run the project checks (lint, typecheck, tests with coverage thresholds), use Node 22.18 or later:

```
npm ci
npm run check
```

`npm run build` compiles to `dist/`.

## Configuration: SonarQube

`sources.sonar.enabled` turns SonarQube on (the backlog and rule P5). Set `sources.sonar.readIssues` to `false` to use SonarQube only as a check: no issues are read from `projectKey` and nothing asks about it, while P5 still runs on the scratch project (`<projectKey>-pbm-scratch`). `enabled: false` turns both off. With `readIssues: false` and GitHub off too the config is refused, because there is no source of bugs. See SPEC section 8.

## License

[MIT](LICENSE)
