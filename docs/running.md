# Running and watching a night

This page is for running Proof by Morning on a repository of your own. The README has the short version; SPEC sections 6.5, 8, 9 and 12 have the reasons.

## What you need

- **Node 22.18 or later**, and a build of this program: `npm ci` and `npm run build` (the commands below run `dist/cli/pbm.js`; `npm link` or `node dist/cli/pbm.js` both work).
- **Docker**, running. The tests an agent writes are run in a container (`sandbox.tests: "docker"`, the default). With `"local"` they run on your machine without a sandbox and `pbm run` refuses to start unless you pass `--allow-local-tests`.
- **Tirion**, installed. Put its absolute path in `tirion.command` of the config (for example `"/usr/local/bin/tirion"`); `pbm run` refuses to start if that file is not an executable.
- **A dedicated clone of the target repository.** Not your working copy: pbm makes worktrees and branches in it. Its `origin` must be exactly the repository in `target.github` (`https://github.com/<owner>/<repo>.git`), with one fetch and one push url, no credentials in the url and no credential helper configured. The target must be a Vitest project that installs with `npm ci` (it has a `package-lock.json`).
- **Four keys**, set as environment variables (below).
- A **SonarQube Cloud scratch project** if you turn SonarQube on (below).

### The four keys

Keep them in a file that only you can read (for example `.env`, mode 0600, never committed), copy the names from `.env.example`, and give the file to the night with `--env-file`. The program never prints a key, and a key it finds in any text it writes is replaced.

| Variable | What it is for | Smallest rights |
|---|---|---|
| `GITHUB_TOKEN` | Reading issues, pushing the `pbm/<bug>` branches, opening draft pull requests | A **fine-grained personal access token** limited to **the one target repository** (not "all repositories"), with repository permissions **Contents: read and write**, **Pull requests: read and write**, **Issues: read**. (GitHub adds Metadata: read by itself.) Nothing else: no Actions, no Administration, no organisation permissions. |
| `ANTHROPIC_API_KEY` | The three model-backed agents (Triage, Skeptic reviewer, Reporter) | An Anthropic API key. Keys have no narrower scope, so make one just for this, in its own workspace, with a monthly spend limit. |
| `PBM_TIRION_PROVIDER_KEY` | Tirion's own model calls (it reads this variable only; nothing is read from `~/.tirion`). It may hold the same Anthropic key. | The same advice as above. A separate key lets you tell the two costs apart. |
| `SONAR_TOKEN` | SonarQube Cloud, only when `sources.sonar.enabled` is `true` | A token of a user who may **Browse** and **Execute Analysis** on the scratch project below, and **Browse** on the real project if `readIssues` is on. It does not need to administer anything. |

`pbm run` starts only when all of the keys it needs are set, and tells you which are not (by name, never a value). Tirion is started without your environment: the GitHub, SonarQube and agent keys never reach it, and the tests never see any key.

### The two Docker images

A night never pulls images (a pull in the middle of the night would be a network step nobody asked for), so pull them once before the first night:

```
docker pull node:22-bookworm-slim
docker pull --platform linux/amd64 sonarsource/sonar-scanner-cli:12.5.0.4351_8.5.0
```

The first runs the target's tests and the `npm ci` for them; use the image named in `sandbox.image` if you changed it. The second runs the SonarQube scanner and is needed only when SonarQube is on (it exists only for `linux/amd64`; on an ARM machine Docker runs it under emulation).

### The SonarQube scratch project

Rule P5 says a fix must add no new SonarQube issue. To measure that, pbm analyses the base commit and then each proven candidate as the next analysis of the **same** project. Doing that on your real project would put every candidate fix, including the ones that are never published, into its history. So pbm uses a separate project, named after the real one with `-pbm-scratch` added: for `projectKey: "acme_shop"` it is `acme_shop-pbm-scratch`.

Create it yourself in SonarQube Cloud, in the organisation named in `sources.sonar.organization`, with **exactly** that key (`pbm setup` does not create it). A public project fits the free plan. If the project is missing or the token cannot use it, the night stops with exit code 5 and a line that names the key. Setting `sources.sonar.enabled` to `false` turns SonarQube off completely: rule P5 and the backlog source both. Setting `sources.sonar.readIssues` to `false` keeps P5 but reads no issues.

## Setting up

1. Copy `pbm.config.example.json` to a place of your own (outside this repository is best), and set `target.repoPath` (the clone; a relative path is relative to the config file), `target.github`, `target.baseBranch`, `tirion.command`, and `sources` (turn SonarQube on only when its scratch project exists). Leave `publish.mode` at `"dry-run"` for now.
2. Write the Tirion settings pbm uses: `pbm setup --config <path>`. This creates `tirion.home` (default `.pbm/tirion-home`) with a settings file that reads the provider key from `PBM_TIRION_PROVIDER_KEY`, with telemetry and memory off and credentials hidden from the commands Tirion runs (it configures no MCP servers). It does not read or copy anything from `~/.tirion`. If the file exists and differs it is left alone; `--force` replaces it.
3. Look at what a night would work on, with no model call and nothing written: `pbm triage --config <path>`.

## A first night: dry run

With `publish.mode: "dry-run"` a night does everything except the two things that leave your machine: it pushes no branch and opens no pull request. It reads the real issues, calls the real models and Tirion, runs the tests in Docker and asks SonarQube.

```
scripts/night.sh --config /path/to/pbm.config.json --env-file /path/to/.env
```

Start it in the evening and look at the report in the morning (or run `pbm run --config <path>` by hand while you watch). Read the report and the proven fixes in it. When you trust it, change `publish.mode` to `"draft-pr"` and run a second night. A night that is already finished is not run again (`pbm run` prints its summary); `--new` starts another one.

In `draft-pr` mode, for each bug whose fix is proven, pbm pushes the branch `pbm/<bug key>` and opens a **draft** pull request with the label `publish.label`, at most `night.maxDraftPrs` (never more than 5) a night. It never merges.

## Tirion and the web

Tirion has no internet in a night. `tirion.denyTools` (default `["web*"]`, each entry letters, digits, `_`, `-` and `*`) is passed to it as `--deny-tool <pattern>`, so a web tool is never offered; set `[]` to pass none. A run that still asks for a permission is retried once at once (reproduce) or loses one fix attempt, and never counts as a failure of the night.

## The second pass

With `night.watch: true` (and `night.secondPass`, default true) the night, when its list is done, first makes one second pass over the bugs it could not finish: no test written, stopped by an error, given up. A bug without a test gets the reproduce step again, a given-up bug gets one more fix attempt; the proof rules and the reviewer are unchanged.
The report says which results came in the second pass, and `pbm status` shows "second pass, bug 3 of 18" while it runs.

## Watching a night

- `pbm status --config <path>`: the phase and every bug's state, once.
- `pbm status --config <path> --watch`: one screen, drawn again every 10 seconds until the night is over or you press Ctrl+C: the phase, the time left, each bug in plain words, the spend, how many kills the night survived and the last 5 log lines. Without a terminal (a pipe, a file) it prints once.
- `pbm city --config <path>`: the city screen, below.

## The city screen

`pbm city` opens a local page (127.0.0.1 only) that shows the night as a skyline: one building per bug in rank order, windows lit in the colour of the bug's state, a moon that follows the clock of the night and a line of dawn that grows in the last hour. Press `L` to hide or show the last log lines. It reads only the night's `events.jsonl`, so it can run beside a live night or after it. `--night <id>` picks another night and `--port` another port (default 4321).

## Where things are

Everything about a night is in `<paths.runs>/<night id>/` (default `runs/<id>/` next to the config; the id is the date, such as `2026-12-21`):

| File | What it is |
|---|---|
| `morning-report.md` | The report to read first: what was proven, what was not, and why. Every number, state and link in it comes from code. |
| `run.log` | The human log, one line per event. |
| `events.jsonl` | The machine log; the city screen reads it. |
| `questions/*.md` | Drafts of questions for the person who reported a bug that could not be reproduced. They are files only; nothing is posted. |
| `stdout.log` | What `scripts/night.sh` printed, including each restart. |

The state needed to resume a night (ledger, worktrees, patches, locks) is in `paths.state` (default `.pbm`). The proven patches of a fix that was not published stay there and are listed in the report.

## Exit codes

`pbm run` ends with one of these codes. One line on stderr says why.

| Code | Meaning | What to do |
|---|---|---|
| 0 | The night is done. | Read the report. |
| 1 | Another error: a refusal to start (a missing key, a missing image, a clone whose origin is wrong, a config that does not validate, a usage error), or a service that could not be reached. | Nothing was started or written for a refusal; fix what the line says and start again. |
| 3 | Another `pbm run` holds the lock. | Wait for it, or find it. A lock left by a process that is gone is taken over by itself. |
| 4 | The config, the base commit of `target.baseBranch`, or the kind of run (`--fake` or not) changed since the night started. | Put the config back, or start another night with `--new`. |
| 5 | The night was stopped for good: a model or Tirion key refused (401/403), the disk is full, a red baseline (the target's tests fail before any fix), or a missing SonarQube scratch project. A report is written. | Fix the cause. After a key or disk problem, `pbm run` continues the same night. After a red baseline the base commit changes when you fix the tests, so use `--new`. |
| 130 | Interrupted by Ctrl+C or SIGTERM. The night was saved. | `pbm run` again resumes it. |

A killed process (power loss, `kill -9`) leaves no code. The next `pbm run` finds the dead lock, stops what the dead process left running, and resumes the night; the log shows `night.resumed`.

## Running it every night

`scripts/night.sh [--config <path>] [--env-file <path>] [--fake] [--allow-local-tests]` runs `pbm run` and starts it again when it dies. When `pbm run` ends with a code other than 0, 3, 4, 5 or 130 the script waits 60 seconds and starts it again (a restart is a resume), at most 10 times and never after the night's deadline. Codes 3, 4 and 5 are never repeated: another start would end the same way. Output goes to the terminal and is appended to `<runs>/<night>/stdout.log`. On macOS it keeps the machine awake with `caffeinate -i` while it runs. Ctrl+C (or SIGTERM) ends `pbm run` cleanly and the script with 130; nothing is started again. It needs `npm run build` first, and works with paths that have spaces in them.

### macOS: launchd

Save as `~/Library/LaunchAgents/com.example.proof-by-morning.plist`, change the paths, then `launchctl load ~/Library/LaunchAgents/com.example.proof-by-morning.plist`. It starts every day at 22:00 while you are logged in; a night that already finished prints its summary and ends.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.example.proof-by-morning</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/me/proof-by-morning/scripts/night.sh</string>
    <string>--config</string>
    <string>/Users/me/night/pbm.config.json</string>
    <string>--env-file</string>
    <string>/Users/me/night/.env</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>22</integer>
    <key>Minute</key>
    <integer>0</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>/Users/me/night/launchd.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/me/night/launchd.log</string>
</dict>
</plist>
```

### Linux: cron

`crontab -e`, and add one line (change the paths):

```
0 22 * * * /home/me/proof-by-morning/scripts/night.sh --config /home/me/night/pbm.config.json --env-file /home/me/night/.env >> /home/me/night/cron.log 2>&1
```

cron has a short `PATH`: put the line `PATH=/usr/local/bin:/usr/bin:/bin` above it, with the folder of `node` and `docker` in it.

## Working on someone else's project

A night must never push to, or open a pull request in, a project that is not yours. Fork it, and set `publish.github` to the fork next to `target.github`, which stays the project whose issues are read:

```json
"target": { "repoPath": "/home/me/cheerio", "github": { "owner": "cheeriojs", "repo": "cheerio" } },
"publish": { "mode": "draft-pr", "github": { "owner": "me", "repo": "cheerio" } }
```

- The clone's `origin` stays the upstream project. Nothing is pushed to it; the branch `pbm/<bug key>` goes to the fork, and the draft pull request is opened inside the fork, from that branch to the fork's own base branch.
- `GITHUB_TOKEN` is a fine-grained token limited to the fork, with Contents and Pull requests read and write. Reading public issues of the upstream project needs no right on it.
- Keep the fork's base branch in step with the upstream one before a night. If it is not at the commit the night started from, the fix is proven but not published (the report says: sync the fork).
- The pull request body names the upstream issue as plain text, so the upstream project gets no notification, and says the draft was not sent to it.
- `pbm run` refuses to start (exit 1) in `draft-pr` mode when the fork cannot be reached with the token, the token cannot push to it, it is the same repository as `target.github`, or its base branch does not exist.

## Playing the made-up demo night

`test/fixtures/events/city-demo.jsonl` is a made-up night: its events were written by hand to show every state of the screen (12 bugs, every colour, a pause because the model API is down, a kill and a resume, three draft PRs and an end). It is not the log of a real run; those are in `runs/`. To play it, put it in a night folder and start the city with `--replay`:

```
mkdir -p runs/demo
cp test/fixtures/events/city-demo.jsonl runs/demo/events.jsonl
node dist/cli/pbm.js city --config pbm.config.example.json --night demo --replay 10
```

`runs` is the `paths.runs` of `pbm.config.example.json`, relative to that file; use the folder your own config names if it differs. The gaps are divided by the speed, so `--replay 10` plays the 13 minutes of the night in about 80 seconds, including a blackout of about 12 seconds. Open the printed address. The page says at the top that it is a replay, and of a made-up night, so nobody takes it for a live or a real one.
